process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error';
import { startInProcess, type InProcess } from '../src/platform/inprocess.js';
import { inProcessHarness } from '../src/platform/harness.js';
import { makeCtx, type Ctx } from '../src/scenarios/ctx.js';

process.env.RESCORE_BATCH = process.env.RESCORE_BATCH ?? '25';

export async function platform(o: { seed?: number; scale?: number } = {}): Promise<{ p: InProcess; ctx: Ctx }> {
  const p = await startInProcess({ seed: o.seed, tuning: { smsReceiptTimeoutMs: 10 * 60_000, whatsappReceiptTimeoutMs: 60 * 60_000, smsPerSecond: 100 } });
  const ctx = makeCtx(p.url, { payment: p.sims.urls.payment, sms: p.sims.urls.sms, whatsapp: p.sims.urls.whatsapp, department: p.sims.urls.department },
    inProcessHarness(p), { seed: o.seed ?? 7, scale: o.scale ?? 300, waitMs: 90_000, burst: 40, quiet: !process.env.VERBOSE });
  return { p, ctx };
}
