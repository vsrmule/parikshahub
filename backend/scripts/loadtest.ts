/**
 * Results-day load test: the moment results go live everyone looks them up.
 * Drives POST /api/results/results/lookup (real roll number + DOB pairs) and
 * GET /api/results/results/meta through the gateway with autocannon.
 *
 *   npx tsx scripts/loadtest.ts --base http://localhost:8080 --duration 30 --connections 200
 *   npx tsx scripts/loadtest.ts --steps 25,50,100,200,400 --duration 20   (find where it starts to struggle)
 *   npx tsx scripts/loadtest.ts --inprocess --applicants 2000          (no Docker: seeds its own platform)
 *
 * Against containers the platform must already hold a published result (the `seed`
 * container does that). Lookups come from one IP: only FAILED lookups are rate
 * limited, and every lookup here is valid, so nothing is throttled.
 */
import autocannon from 'autocannon';
import fs from 'node:fs';
import { Api } from '../src/client/api.js';
import { PASSWORD } from '../src/scenarios/ctx.js';

const argv = process.argv.slice(2);
const flag = (k: string) => argv.includes(`--${k}`);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

const duration = Number(opt('duration', '30'));
const connections = Number(opt('connections', '200'));
let base = opt('base', 'http://localhost:8080');
let stop = async () => {};

if (flag('inprocess')) {
  process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error';
  const { startInProcess } = await import('../src/platform/inprocess.js');
  const { seed } = await import('./seed.js');
  const p = await startInProcess({ tuning: { smsReceiptTimeoutMs: 10 * 60_000 } });
  base = p.url;
  stop = () => p.stop();
  await seed(base, Number(opt('applicants', '2000')), 'published', 42, p.sims.urls as any);
}

const api = new Api(base);
await api.loginStaff('controller', PASSWORD);
const pairs: { rollNo: string; dob: string }[] = [];
for (let after = ''; ;) {
  const page = await api.ok('GET', `/api/allocation/admin/assignments?after=${after}&limit=10000`, undefined, { as: 'controller' });
  for (const x of page) pairs.push({ rollNo: x.roll_no, dob: x.dob });
  if (page.length < 10000) break;
  after = page[page.length - 1].roll_no;
}
if (!pairs.length) throw new Error('no candidates on the platform: run the seed first');
const meta = await api.ok('GET', '/api/results/results/meta');
if (!meta.current) throw new Error('no published result yet: run the seed (stage published) first');
console.log(`load test: ${base}, ${pairs.length} candidates, revision ${meta.current.revision}, ${connections} connections for ${duration}s`);

let i = 0;
async function stage(conns: number) {
  const errorSamples = new Map<string, number>();
  const run = autocannon({
    url: base,
    connections: conns,
    duration,
    requests: [
      {
        method: 'POST', path: '/api/results/results/lookup', headers: { 'content-type': 'application/json' },
        setupRequest: (req: any) => { const p = pairs[i++ % pairs.length]; req.body = JSON.stringify(p); return req; },
      },
      { method: 'GET', path: '/api/results/results/meta' },
    ],
  });
  (run as unknown as NodeJS.EventEmitter).on('reqError', (e: Error) => { const k = e?.message ?? String(e); errorSamples.set(k, (errorSamples.get(k) ?? 0) + 1); });
  const r = await run;
  return {
    connections: conns, requests: r.requests.total, rps: Math.round(r.requests.average),
    latencyMs: { p50: r.latency.p50, p90: r.latency.p90, p99: r.latency.p99, max: r.latency.max },
    status: { '2xx': r['2xx'], '4xx': r['4xx'], '5xx': r['5xx'], errors: r.errors, timeouts: r.timeouts, errorKinds: Object.fromEntries(errorSamples) },
  };
}

// --steps 25,50,100,200: same load at rising concurrency, to find where latency climbs while throughput stops growing.
const steps = opt('steps', String(connections)).split(',').map(Number);
const stages = [];
for (const c of steps) {
  const s = await stage(c);
  stages.push(s);
  console.log(`${String(c).padStart(5)} conns  ${String(s.rps).padStart(6)} req/s  p50 ${s.latencyMs.p50} ms  p99 ${s.latencyMs.p99} ms  5xx ${s.status['5xx']}  errors ${s.status.errors}`);
}
const summary = { base, candidates: pairs.length, durationSPerStage: duration, stages };
console.log(JSON.stringify(summary, null, 2));
const report = opt('report', '');
if (report) fs.writeFileSync(report, JSON.stringify(summary, null, 2));
const bad = stages.some((s) => s.status['5xx'] || s.status.errors);
await stop();
process.exit(bad ? 1 : 0);
