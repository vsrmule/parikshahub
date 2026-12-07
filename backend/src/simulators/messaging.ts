import express from 'express';
import { sha256 } from '../shared/hash.js';
import { log } from '../shared/log.js';

/**
 * SMS / WhatsApp vendor simulator.
 *  - rate limit (SMS: 100/s): beyond it, 429
 *  - silent drop rate (SMS: 2%): accepted (200) but never delivered and no receipt
 *  - receipt delay (WhatsApp: late)
 *  - idempotent on clientRef: the same ref is never sent twice
 * GET /stats and GET /phones/:to show what each phone actually received, so the
 * scenario runner can prove "nobody got the same message twice".
 */
export function messagingSimulator(name: 'sms' | 'whatsapp', opts: { receiptUrl: string; seed?: number }) {
  const app = express();
  app.use(express.json());
  const faults = {
    ratePerSecond: name === 'sms' ? 100 : 1000,
    dropRate: name === 'sms' ? 0.02 : 0,
    receiptDelayMs: name === 'sms' ? 50 : 500,
    down: false,
  };
  const sent = new Map<string, { to: string; text: string; vendorId: string; dropped: boolean }>();
  const window = { sec: 0, n: 0 };
  const stats = { accepted: 0, dropped: 0, rateLimited: 0, receipts: 0 };
  // Deterministic "random" drop from the client ref + seed: repeatable runs.
  const drops = (ref: string) => parseInt(sha256(`${opts.seed ?? 0}:${ref}`).slice(0, 8), 16) / 0xffffffff < faults.dropRate;

  app.post('/messages', (req, res) => {
    if (faults.down) { res.status(503).json({ error: 'vendor down' }); return; }
    const { clientRef, to, text } = req.body;
    const prior = sent.get(clientRef);
    if (prior) { res.json({ vendorId: prior.vendorId, duplicate: true }); return; }
    const sec = Math.floor(Date.now() / 1000);
    if (window.sec !== sec) { window.sec = sec; window.n = 0; }
    if (++window.n > faults.ratePerSecond) { stats.rateLimited++; res.status(429).json({ error: 'rate limited' }); return; }
    const vendorId = `${name}_${sent.size + 1}`;
    const dropped = drops(clientRef);
    sent.set(clientRef, { to, text, vendorId, dropped });
    stats.accepted++;
    if (dropped) stats.dropped++;
    else {
      setTimeout(() => {
        fetch(opts.receiptUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientRef, status: 'delivered' }) })
          .then(() => { stats.receipts++; })
          .catch((e) => log.warn({ err: e.message }, `${name} receipt failed`));
      }, faults.receiptDelayMs);
    }
    res.json({ vendorId });
  });

  app.get('/stats', (_req, res) => {
    const perPhone = new Map<string, number>();
    let duplicates = 0;
    for (const m of sent.values()) {
      if (m.dropped) continue;
      const k = `${m.to}|${m.text}`;
      const n = (perPhone.get(k) ?? 0) + 1;
      perPhone.set(k, n);
      if (n > 1) duplicates++;
    }
    res.json({ ...stats, delivered: stats.accepted - stats.dropped, duplicateDeliveries: duplicates });
  });
  /** Per recipient: how many messages actually reached the phone (dropped ones excluded). */
  app.get('/recipients', (_req, res) => {
    const out: Record<string, number> = {};
    for (const m of sent.values()) if (!m.dropped) out[m.to] = (out[m.to] ?? 0) + 1;
    res.json(out);
  });
  app.get('/phones/:to', (req, res) => { res.json([...sent.values()].filter((m) => m.to === req.params.to && !m.dropped).map((m) => m.text)); });
  app.post('/control', (req, res) => { Object.assign(faults, req.body); res.json(faults); });
  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  return { app, faults, sent, stats };
}
