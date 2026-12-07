import express from 'express';
import { canonical, hmacSign } from '../shared/hash.js';
import { log } from '../shared/log.js';

/**
 * Payment gateway simulator. Behaves like the real one described by Finance:
 * initiation can time out, callbacks can be duplicated or arrive late, and the
 * status API can disagree with the callback for a while.
 *
 * Fault switches (POST /control):
 *   initiateTimeout   : delay the initiate response past the client timeout
 *   duplicateCallbacks: number of copies of each callback to send (default 1)
 *   holdLastCallback  : keep the last copy back until POST /control/release (the "hour late" one)
 *   statusLagMs       : status API keeps answering "pending" this long after a payment succeeds
 *   autoPayMs         : simulate the candidate completing payment this long after initiation (-1 = never)
 *   autoOutcome       : 'succeeded' | 'failed'
 */
export function paymentSimulator(opts: { secret: string; post?: (url: string, body: any, headers: Record<string, string>) => Promise<void> }) {
  const app = express();
  app.use(express.json());
  const faults = { initiateTimeout: false, duplicateCallbacks: 1, holdLastCallback: false, statusLagMs: 0, autoPayMs: 50, autoOutcome: 'succeeded' as 'succeeded' | 'failed' };
  const payments = new Map<string, { ref: string; amountPaise: number; callbackUrl: string; status: 'pending' | 'succeeded' | 'failed'; paidAt?: number; charges: number }>();
  const refunds = new Map<string, { ref: string; amountPaise: number; refundRef: string }>();
  const held: { url: string; body: any }[] = [];
  let eventSeq = 0;
  const post = opts.post ?? (async (url, body, headers) => {
    await fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers }, signal: AbortSignal.timeout(5000) });
  });

  async function send(url: string, body: any) {
    try { await post(url, body, { 'x-gateway-signature': hmacSign(opts.secret, canonical(body)) }); } catch (e) { log.warn({ err: (e as Error).message }, 'sim gateway callback failed'); }
  }

  async function complete(ref: string, outcome: 'succeeded' | 'failed') {
    const p = payments.get(ref);
    if (!p || p.status !== 'pending') return p;
    p.status = outcome;
    if (outcome === 'succeeded') { p.paidAt = Date.now(); p.charges++; }
    const body = { eventId: `evt_${ref}_${outcome}`, ref, status: outcome, amountPaise: p.amountPaise };
    // Duplicate callbacks carry the SAME gateway event id (that is what a retried webhook looks like).
    for (let i = 0; i < faults.duplicateCallbacks; i++) {
      // The held ("hour late") copy is re-sent by the gateway as a new delivery attempt with its own event id.
      if (faults.holdLastCallback && i === faults.duplicateCallbacks - 1) held.push({ url: p.callbackUrl, body: { ...body, eventId: `${body.eventId}_redelivery` } });
      else await send(p.callbackUrl, body);
    }
    eventSeq++;
    return p;
  }

  app.post('/payments', async (req, res) => {
    const { ref, amountPaise, callbackUrl } = req.body;
    if (!payments.has(ref)) payments.set(ref, { ref, amountPaise, callbackUrl, status: 'pending', charges: 0 });
    if (faults.autoPayMs >= 0) setTimeout(() => void complete(ref, faults.autoOutcome), faults.autoPayMs);
    if (faults.initiateTimeout) await new Promise((r) => setTimeout(r, 6000)); // the client gives up at 5 s
    res.json({ checkoutUrl: `/sim/pay/${ref}` });
  });

  app.get('/payments/:ref', (req, res) => {
    const p = payments.get(req.params.ref);
    if (!p) { res.json({ status: 'unknown' }); return; }
    const lagging = p.status === 'succeeded' && p.paidAt && Date.now() - p.paidAt < faults.statusLagMs;
    res.json({ status: lagging ? 'pending' : p.status });
  });

  /** The candidate finishing (or abandoning) checkout. */
  app.post('/payments/:ref/complete', async (req, res) => {
    const p = await complete(req.params.ref, req.body?.outcome ?? 'succeeded');
    res.json(p ?? { error: 'unknown ref' });
  });

  app.post('/refunds', (req, res) => {
    const { idempotencyKey, ref, amountPaise } = req.body;
    let r = refunds.get(idempotencyKey);
    if (!r) refunds.set(idempotencyKey, (r = { ref, amountPaise, refundRef: `rf_${idempotencyKey.slice(0, 8)}_${refunds.size + 1}` }));
    res.json({ refundRef: r.refundRef });
  });

  app.post('/control', (req, res) => { Object.assign(faults, req.body); res.json(faults); });
  app.post('/control/release', async (_req, res) => {
    const items = held.splice(0);
    for (const h of items) await send(h.url, h.body);
    res.json({ released: items.length });
  });
  /** Money as the gateway sees it: what was charged and refunded per payment reference. */
  app.get('/ledger', (_req, res) => {
    const refundedRefs: Record<string, number> = {};
    for (const r of refunds.values()) refundedRefs[r.ref] = (refundedRefs[r.ref] ?? 0) + 1;
    res.json({
      payments: [...payments.values()].map((p) => ({ ref: p.ref, status: p.status, charges: p.charges, refunds: refundedRefs[p.ref] ?? 0 })),
      refundCount: refunds.size,
    });
  });
  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  return { app, faults, payments, refunds, held };
}
