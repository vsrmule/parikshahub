import express from 'express';
import { Api } from '../client/api.js';
import { encodeSheet, makeSheet } from '../shared/sheet-format.js';
import { sha256 } from '../shared/hash.js';

export interface HubSheet { sheetId: string; rollNo: string | null; shift: number; answers: string; faint?: number[]; corrupt?: boolean }

export function sheetBytes(s: HubSheet): Buffer {
  const buf = encodeSheet(makeSheet(s.sheetId, s.rollNo, s.shift, s.answers, s.faint ?? []));
  if (!s.corrupt) return buf;
  // A damaged file: right size, scrambled body (checksum will not match).
  const bad = Buffer.from(buf);
  for (let i = 40; i < bad.length - 70; i += 7) bad[i] = 0x23;
  return bad;
}

/**
 * Scanning hub behaviour: announce the batch manifest, then upload sheets one
 * by one. `breakAfter` simulates the connection dropping part-way; calling
 * again with the same batch id resumes by asking which sheets are missing.
 */
export async function uploadBatch(api: Api, as: string, batchId: string, sheets: HubSheet[], o: { breakAfter?: number; concurrency?: number } = {}) {
  const bytes = new Map(sheets.map((s) => [s.sheetId, sheetBytes(s)]));
  const status = await api.ok('POST', '/api/scanning/hub/batches', { batchId, sheets: sheets.map((s) => ({ sheetId: s.sheetId, sha256: sha256(bytes.get(s.sheetId)!) })) }, { as });
  const missing: string[] = status.missing;
  let sent = 0;
  const conc = o.concurrency ?? 8;
  for (let i = 0; i < missing.length; i += conc) {
    const part = missing.slice(i, i + conc);
    if (o.breakAfter !== undefined && sent + part.length > o.breakAfter) {
      const room = o.breakAfter - sent;
      await Promise.all(part.slice(0, room).map((id) => api.ok('PUT', `/api/scanning/hub/batches/${batchId}/sheets/${id}`, undefined, { as, raw: bytes.get(id) })));
      // the next sheet goes out truncated: the platform must reject it, not store half a sheet
      const victim = part[room];
      if (victim) {
        const half = bytes.get(victim)!.subarray(0, Math.floor(bytes.get(victim)!.length / 2));
        const r = await api.req('PUT', `/api/scanning/hub/batches/${batchId}/sheets/${victim}`, undefined, { as, raw: Buffer.from(half) });
        if (r.status !== 422) throw new Error(`truncated upload not rejected: ${r.status}`);
      }
      return { broken: true, sent: sent + room };
    }
    await Promise.all(part.map((id) => api.ok('PUT', `/api/scanning/hub/batches/${batchId}/sheets/${id}`, undefined, { as, raw: bytes.get(id) })));
    sent += part.length;
  }
  return { broken: false, sent, final: await api.ok('GET', `/api/scanning/hub/batches/${batchId}`, undefined, { as }) };
}

/** HTTP wrapper so the hub can also be driven by hand: POST /upload { batchId, sheets, breakAfter }. */
export function hubSimulator(gatewayUrl: string, login: () => Promise<string>) {
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.post('/upload', async (req, res) => {
    const api = new Api(gatewayUrl);
    api.tokens.hub = await login();
    res.json(await uploadBatch(api, 'hub', req.body.batchId, req.body.sheets, { breakAfter: req.body.breakAfter }));
  });
  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  return { app };
}
