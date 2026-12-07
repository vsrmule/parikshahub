/**
 * Scenario runner: plays any of the 18 scenarios from the brief against
 *   - the running containers (default): faults are real (docker compose stop/kill,
 *     a worker that crashes mid-job via CRASH_AFTER_JOBS), and the platform is
 *     reset (databases, broker vhost, redis) before each scenario; or
 *   - a fresh in-process platform (--inprocess), no Docker needed.
 * Each scenario ends by checking every invariant of every service.
 *
 *   npx tsx scripts/scenario-runner.ts --all
 *   npx tsx scripts/scenario-runner.ts --scenario 4,11 --seed 7 --scale 2000
 *   npx tsx scripts/scenario-runner.ts --all --inprocess
 *   docker compose --profile tools run --rm scenarios --all          (from inside the compose network)
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { SCENARIOS } from '../src/scenarios/scenarios.js';
import { makeCtx, type Harness } from '../src/scenarios/ctx.js';
import { eventually } from '../src/client/api.js';
import { SERVICES } from '../src/gateway/server.js';

const sh = promisify(execFile);
const argv = process.argv.slice(2);
const flag = (k: string) => argv.includes(`--${k}`);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

const ids = flag('all') ? Object.keys(SCENARIOS).map(Number) : opt('scenario', '').split(',').filter(Boolean).map(Number);
if (!ids.length || ids.some((i) => !SCENARIOS[i])) {
  console.log('usage: scenario-runner (--all | --scenario 1,4,11) [--seed N] [--scale N] [--base URL] [--sims docker|host] [--inprocess] [--no-reset] [--report file.json]');
  for (const [k, s] of Object.entries(SCENARIOS)) console.log(`  ${k.padStart(2)}  ${s.title}`);
  process.exit(ids.length ? 1 : 0);
}
const seed = Number(opt('seed', '42'));
const inprocess = flag('inprocess');
const scale = Number(opt('scale', inprocess ? '300' : '1000'));
const base = opt('base', 'http://localhost:8080');
const inNetwork = opt('sims', 'host') === 'docker';
const sims = inNetwork
  ? { payment: 'http://sim-payment:3000', sms: 'http://sim-sms:3000', whatsapp: 'http://sim-whatsapp:3000', department: 'http://sim-department:3000' }
  : { payment: 'http://localhost:8081', sms: 'http://localhost:8082', whatsapp: 'http://localhost:8083', department: 'http://localhost:8084' };
const rabbitApi = inNetwork ? 'http://rabbitmq:15672/api' : 'http://localhost:15672/api';
const rabbitAuth = { authorization: `Basic ${Buffer.from('ph:ph').toString('base64')}` };

// ------------------------------------------------------------------ docker compose harness
function composeFile() {
  if (process.env.COMPOSE_FILE) return process.env.COMPOSE_FILE;
  for (let d = process.cwd(); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'docker-compose.yml'))) return path.join(d, 'docker-compose.yml');
    if (path.dirname(d) === d) throw new Error('docker-compose.yml not found (set COMPOSE_FILE)');
  }
}
const compose = async (...args: string[]) => {
  const { stdout } = await sh('docker', ['compose', '-f', composeFile(), '-p', process.env.COMPOSE_PROJECT_NAME ?? 'parikshahub', '--profile', 'legacy', ...args], { maxBuffer: 64 << 20 });
  return stdout;
};
const docker = async (...args: string[]) => (await sh('docker', args)).stdout;
const APP_ROLES = ['gateway', ...SERVICES, 'refund-worker', 'allocation-worker', 'admitcard-worker', 'ingest-worker', 'scoring-worker', 'notify-worker', 'sim-payment', 'sim-sms', 'sim-whatsapp', 'sim-department', 'sim-hub'];

const budgetName = (c: string) => `ph-budget-${c}`;
async function removeBudget(c: string) { await docker('rm', '-f', budgetName(c)).catch(() => {}); }
async function budgetRunning(c: string) {
  try { return (await docker('inspect', '-f', '{{.State.Running}}', budgetName(c))).trim() === 'true'; } catch { return false; }
}
const budgets = new Set<string>();

async function rabbitQuiet() {
  const r = await fetch(`${rabbitApi}/queues?columns=name,consumers,messages`, { headers: rabbitAuth });
  const qs = (await r.json()) as { name: string; consumers: number; messages: number }[];
  return qs.filter((q) => q.consumers > 0).every((q) => q.messages === 0);
}

const containerHarness: Harness = {
  async stop(c) { await removeBudget(c); await compose('stop', c); },
  async kill(c) {
    // A budgeted run already died mid-job (CRASH_AFTER_JOBS); a running worker is SIGKILLed now, mid-whatever.
    await removeBudget(c);
    await compose('kill', '-s', 'SIGKILL', c).catch(() => {});
  },
  async start(c, o) {
    if (o?.budget) {
      // A one-off copy of the worker that handles `budget` jobs and then crashes inside the next one.
      await removeBudget(c);
      await compose('run', '-d', '--rm', '--no-deps', '--name', budgetName(c), '-e', `CRASH_AFTER_JOBS=${o.budget}`, c);
      budgets.add(c);
      return;
    }
    await compose('up', '-d', '--no-deps', c);
  },
  async settle() {
    const until = Date.now() + 5 * 60_000;
    for (const c of budgets) {
      while (Date.now() < until && await budgetRunning(c)) await new Promise((r) => setTimeout(r, 500));
      await removeBudget(c);
    }
    budgets.clear();
    // quiet = every consumed queue empty, three checks in a row
    let calm = 0;
    while (Date.now() < until && calm < 3) { calm = (await rabbitQuiet().catch(() => false)) ? calm + 1 : 0; await new Promise((r) => setTimeout(r, 1000)); }
  },
};

const DATABASES = ['registration', 'allocation', 'scanning', 'scoring', 'results', 'notification', 'audit'];
async function resetPlatform() {
  process.stdout.write('  resetting platform (databases, broker, redis)… ');
  for (const c of [...budgets]) await removeBudget(c);
  await compose('stop', ...APP_ROLES, 'scoring-worker-v1');
  for (const d of DATABASES) {
    await compose('exec', '-T', 'postgres', 'psql', '-U', 'ph', '-d', 'ph', '-c', `DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
    await compose('exec', '-T', 'postgres', 'psql', '-U', 'ph', '-d', 'ph', '-c', `CREATE DATABASE ${d}`);
  }
  await fetch(`${rabbitApi}/vhosts/%2F`, { method: 'DELETE', headers: rabbitAuth });
  await fetch(`${rabbitApi}/vhosts/%2F`, { method: 'PUT', headers: rabbitAuth });
  await fetch(`${rabbitApi}/permissions/%2F/ph`, { method: 'PUT', headers: { ...rabbitAuth, 'content-type': 'application/json' }, body: JSON.stringify({ configure: '.*', write: '.*', read: '.*' }) });
  await compose('exec', '-T', 'redis', 'redis-cli', 'FLUSHALL');
  await compose('up', '-d', '--no-deps', ...APP_ROLES);
  for (const s of SERVICES) await eventually(`${s} up`, async () => (await fetch(`${base}/api/${s}/healthz`).catch(() => undefined))?.ok, 5 * 60_000, 1000);
  await eventually('sims up', async () => (await Promise.all(Object.values(sims).map((u) => fetch(`${u}/control`).then((r) => r.status < 500).catch(() => false)))).every(Boolean), 120_000, 1000);
  console.log('ready');
}

// ------------------------------------------------------------------ run
type Row = { id: number; title: string; ok: boolean; seconds: number; result?: unknown; error?: string };
const rows: Row[] = [];
console.log(`ParikshaHub scenario runner — ${inprocess ? 'in-process platform' : `containers via ${base}`}, seed ${seed}, scale ${scale}`);

for (const id of ids) {
  const s = SCENARIOS[id];
  console.log(`\n[S${id}] ${s.title}`);
  const t0 = Date.now();
  let stopPlatform = async () => {};
  try {
    let ctx;
    if (inprocess) {
      const { startInProcess } = await import('../src/platform/inprocess.js');
      const { inProcessHarness } = await import('../src/platform/harness.js');
      const p = await startInProcess({ seed: seed + id, tuning: { smsReceiptTimeoutMs: 10 * 60_000, whatsappReceiptTimeoutMs: 60 * 60_000, smsPerSecond: 100 } });
      stopPlatform = () => p.stop();
      ctx = makeCtx(p.url, p.sims.urls as typeof sims, inProcessHarness(p), { seed: seed + id, scale, waitMs: 120_000, burst: 40 });
    } else {
      if (!flag('no-reset')) await resetPlatform();
      ctx = makeCtx(base, sims, containerHarness, { seed: seed + id, scale, waitMs: 15 * 60_000, burst: 250 });
    }
    const result = await s.run(ctx);
    rows.push({ id, title: s.title, ok: true, seconds: Math.round((Date.now() - t0) / 1000), result });
    console.log(`  PASS in ${rows.at(-1)!.seconds}s ${JSON.stringify(result).slice(0, 600)}`);
  } catch (e) {
    rows.push({ id, title: s.title, ok: false, seconds: Math.round((Date.now() - t0) / 1000), error: (e as Error).stack ?? String(e) });
    console.log(`  FAIL in ${rows.at(-1)!.seconds}s\n  ${(e as Error).message}`);
  } finally {
    await stopPlatform().catch(() => {});
  }
}

console.log('\n  #  result  secs  scenario');
for (const r of rows) console.log(`${String(r.id).padStart(3)}  ${r.ok ? 'PASS  ' : 'FAIL  '}  ${String(r.seconds).padStart(4)}  ${r.title}`);
const failed = rows.filter((r) => !r.ok).length;
console.log(`\n${rows.length - failed}/${rows.length} passed`);
const report = opt('report', '');
if (report) fs.writeFileSync(report, JSON.stringify({ seed, scale, mode: inprocess ? 'inprocess' : 'containers', at: new Date().toISOString(), rows }, null, 2));
process.exit(failed ? 1 : 0);
