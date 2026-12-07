/**
 * Demo data through the public API: centres, departments, applicants (fees
 * settled), allocation, admit cards, the exam (attendance + scanned sheets),
 * provisional and final keys, and a published result. Idempotent enough to be
 * re-run (bulk import and offline fees de-duplicate by application number).
 *
 *   tsx scripts/seed.ts --base http://localhost:8080 --applicants 2000 --stage published
 *   stages: registered | allocated | cards | exam | keys | published
 */
import { eventually } from '../src/client/api.js';
import { SERVICES } from '../src/gateway/server.js';
import { makeCtx } from '../src/scenarios/ctx.js';
import { setupExam, releaseCards, holdExam, uploadSheets, publishProvisionalKeys, waitScanningClosed, advance, publishFinalKeys, waitAllScored, requestRevision, loginAll, goLive } from '../src/scenarios/fixtures.js';

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : process.env[k.toUpperCase()] ?? d; };
const STAGES = ['registered', 'allocated', 'cards', 'exam', 'keys', 'published'];

export type SimUrls = { payment: string; sms: string; whatsapp: string; department: string };
const defaultSims = (): SimUrls => ({ payment: arg('payment', 'http://sim-payment:3000'), sms: arg('sms', 'http://sim-sms:3000'), whatsapp: arg('whatsapp', 'http://sim-whatsapp:3000'), department: arg('department', 'http://sim-department:3000') });

export async function seed(base: string, applicants: number, stage: string, seedNo = 42, sims: SimUrls = defaultSims()) {
  const noop = { stop: async () => {}, kill: async () => {}, start: async () => {}, settle: async () => {} };
  const ctx = makeCtx(base, sims, noop, { seed: seedNo, scale: applicants, waitMs: 30 * 60_000 });
  if (stage === 'none') { console.log('seed skipped (stage none)'); return; }
  const upto = STAGES.indexOf(stage);
  if (upto < 0) throw new Error(`unknown stage ${stage}; one of ${STAGES.join(', ')}`);
  // Containers come up in any order (crash-only): wait until every service answers through the gateway.
  for (const svc of SERVICES) {
    await eventually(`${svc} reachable`, async () => (await fetch(`${base}/api/${svc}/healthz`).catch(() => undefined))?.ok, 5 * 60_000, 1000);
  }
  await loginAll(ctx);
  const existing = await ctx.api.ok('GET', '/api/allocation/admin/allocation/readiness', undefined, { as: 'controller' });
  if (existing.candidates > 0) { ctx.log(`already seeded (${existing.candidates} candidates); nothing to do`); return; }
  const exam = await setupExam(ctx, { allocate: upto >= 1 });
  if (upto >= 2) await releaseCards(ctx);
  if (upto >= 3) { await holdExam(ctx, exam); await uploadSheets(ctx, exam.sheets, `SEED${seedNo}`); }
  if (upto >= 4) { await publishProvisionalKeys(ctx, exam); await waitScanningClosed(ctx); await advance(ctx, 3600_000 + 60_000); await publishFinalKeys(ctx, exam, { revise: true }); await waitAllScored(ctx); }
  if (upto >= 5) { const r = await requestRevision(ctx, 'Final result of the 2026 written examination'); if (arg('golive', 'yes') !== 'no') { await goLive(ctx, r.publishAt); await eventually('result visible', async () => (await ctx.api.ok('GET', '/api/results/results/meta')).current, 120_000); ctx.log(`revision ${r.revision} is live (platform clock moved to ${r.publishAt})`); } else ctx.log(`revision ${r.revision} goes live at ${r.publishAt}`); }
  const c = exam.roster[0];
  ctx.log('demo logins', { candidate: `${exam.applicants[0].applicationNo} / ${process.env.DEMO_PASSWORD ?? 'demo123'}`, lookup: c ? `roll ${c.rollNo}, dob ${c.dob}` : '-' });
}

if (/seed\.(ts|js)$/.test(process.argv[1] ?? '')) {
  seed(arg('base', 'http://gateway:3000'), Number(arg('applicants', '2000')), arg('stage', 'published'), Number(arg('seed', '42')))
    .then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
}
