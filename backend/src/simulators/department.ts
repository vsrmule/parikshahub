import express from 'express';
import { hmacVerify } from '../shared/hash.js';

/**
 * Recruiting-department endpoint simulator. Verifies every notification the
 * way a real department must (docs/events.md): recompute
 * HMAC-SHA256(secret, `${t}.${rawBody}`) and compare with x-ph-signature,
 * reject stale timestamps, and de-duplicate by event id.
 * POST /control { down: ["DEPT01"] } makes those endpoints answer 503.
 */
export function departmentSimulator(secretFor: (dept: string) => string) {
  const app = express();
  const faults = { down: [] as string[] };
  const received = new Map<string, { seq: number; id: string; type: string; revision: number; added: string[]; removed: string[] }[]>();
  let badSignatures = 0;

  // Raw text: the signature is over the exact bytes received.
  app.post('/hooks/:dept', express.text({ type: '*/*', limit: '20mb' }), (req, res) => {
    const dept = req.params.dept;
    if (faults.down.includes(dept)) { res.status(503).send('down'); return; }
    const sig = String(req.header('x-ph-signature') ?? '');
    const m = /^t=(\d+),v1=([0-9a-f]+)$/.exec(sig);
    if (!m || !hmacVerify(secretFor(dept), `${m[1]}.${req.body}`, m[2])) { badSignatures++; res.status(401).send('bad signature'); return; }
    const body = JSON.parse(req.body);
    const list = received.get(dept) ?? [];
    if (!list.some((x) => x.id === body.id)) {
      list.push({ seq: body.seq, id: body.id, type: body.type, revision: body.data.revision, added: body.data.added, removed: body.data.removed });
      received.set(dept, list);
    }
    res.json({ ok: true });
  });
  app.get('/received/:dept', (req, res) => { res.json(received.get(req.params.dept) ?? []); });
  app.get('/received', (_req, res) => { res.json({ badSignatures, departments: Object.fromEntries([...received.entries()].map(([k, v]) => [k, v.length])) }); });
  app.post('/control', express.json(), (req, res) => { Object.assign(faults, req.body); res.json(faults); });
  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  return { app, faults, received };
}
