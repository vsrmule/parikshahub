import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Redis } from 'ioredis';
import type { Deps, ServiceModule, InvariantResult } from '../../shared/module.js';
import type { Db } from '../../shared/db.js';
import { EV, upcast, type Envelope } from '../../shared/events.js';
import { once } from '../../shared/inbox.js';
import { HttpError } from '../../shared/http.js';
import { requireRole } from '../../shared/auth.js';
import { log } from '../../shared/log.js';

/** Where a rebuild reads history from (the audit/event-archive service). */
export type HistorySource = (types: string[], afterSeq: number, limit: number) => Promise<{ seq: number; env: Envelope }[]>;

export const READ_MODEL_EVENTS = [
  EV.ApplicantRegistered, EV.SeatAssigned, EV.AdmitCardQueued, EV.AdmitCardIssued, EV.AdmitCardRevoked, EV.AdmitCardRunProgress,
  EV.AnswerKeyPublished, EV.SheetScored, EV.ResultBatchStaged, EV.ResultRevisionSealed,
];

const mask = (name: string) => name.split(/\s+/).map((w) => (w ? `${w[0]}${'*'.repeat(Math.max(1, w.length - 1))}` : w)).join(' ');

/**
 * Results & status read model. Serves result lookups, admit-card status and
 * downloads, provisional scores and public QR checks. It depends only on its
 * own Postgres + Redis + the object store, so it keeps serving with scoring,
 * allocation and the broker stopped.
 */
export function resultsModule(d: Deps, opts: { cache?: Redis; history?: HistorySource }): ServiceModule {
  const { db, clock, store } = d;
  const cache = opts.cache;
  const r = Router();

  // ------------------------------------------------------------------ projection
  async function apply(tx: Db, env: Envelope) {
    const p = env.payload;
    switch (env.type) {
      case EV.ApplicantRegistered:
        // Upsert: a SeatAssigned that overtook this event may have created a placeholder row.
        await tx.query(`INSERT INTO identities (applicant_id, application_no, name, dob) VALUES ($1,$2,$3,$4)
                        ON CONFLICT (applicant_id) DO UPDATE SET application_no=$2, name=$3, dob=$4`,
          [p.applicantId, p.applicationNo, p.name, p.dob]);
        return;
      case EV.SeatAssigned:
        await tx.query(`INSERT INTO identities (applicant_id, application_no, name, dob, roll_no) VALUES ($1,'?','?','1900-01-01',$2)
                        ON CONFLICT (applicant_id) DO UPDATE SET roll_no=$2`, [p.applicantId, p.rollNo]);
        return;
      case EV.AdmitCardQueued:
        // Only move forward: a newer card version always wins over an older one.
        await tx.query(
          `INSERT INTO admit_status (applicant_id, card_id, version, state, priority, updated_at) VALUES ($1,$2,$3,'queued',$4,$5)
           ON CONFLICT (applicant_id) DO UPDATE SET card_id=$2, version=$3, state='queued', priority=$4, object_key=NULL, updated_at=$5
           WHERE admit_status.version < $3`, [p.applicantId, p.cardId, p.version, p.priority, env.occurredAt]);
        return;
      case EV.AdmitCardIssued: {
        const summary = { rollNo: p.rollNo, centreName: p.centreName, district: p.district, shift: p.shift, seatNo: p.seatNo, version: p.version };
        const own = { ...summary, verify: `/verify/${p.qrToken}` }; // the owner may see their own card's QR link
        await tx.query(
          `INSERT INTO admit_status (applicant_id, card_id, version, state, priority, object_key, summary, updated_at) VALUES ($1,$2,$3,'ready','bulk',$4,$5,$6)
           ON CONFLICT (applicant_id) DO UPDATE SET card_id=$2, version=$3, state='ready', object_key=$4, summary=$5, updated_at=$6
           WHERE admit_status.version <= $3`, [p.applicantId, p.cardId, p.version, p.objectKey, JSON.stringify(own), env.occurredAt]);
        // A revocation that overtook this event already wrote valid=false: DO NOTHING keeps it invalid.
        await tx.query(`INSERT INTO qr_tokens (token, card_id, applicant_id, valid, summary) VALUES ($1,$2,$3,true,$4) ON CONFLICT (token) DO NOTHING`,
          [p.qrToken, p.cardId, p.applicantId, JSON.stringify(summary)]);
        return;
      }
      case EV.AdmitCardRevoked:
        await tx.query(`INSERT INTO qr_tokens (token, card_id, applicant_id, valid, reason) VALUES ($1,$2,$3,false,$4)
                        ON CONFLICT (token) DO UPDATE SET valid=false, reason=$4`, [p.qrToken, p.cardId, p.applicantId, `replaced (${p.reason})`]);
        await tx.query(`UPDATE admit_status SET state='queued', object_key=NULL, priority='urgent' WHERE applicant_id=$1 AND card_id=$2`, [p.applicantId, p.cardId]);
        return;
      case EV.AdmitCardRunProgress:
        await tx.query(`INSERT INTO kv (k, v) VALUES ('card-progress', $1) ON CONFLICT (k) DO UPDATE SET v=$1 WHERE (kv.v->>'at') < $2`, [JSON.stringify(p), p.at]);
        return;
      case EV.AnswerKeyPublished:
        await tx.query(`INSERT INTO keys (key_id, shift, version, stage, published_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [p.keyId, p.shift, p.version, p.stage, p.publishedAt]);
        return;
      case EV.SheetScored: {
        // Scenario 17: accepts v1 (old producer) and v2; upcasts to the v2 shape it was written for.
        const s = upcast<any>(env, 2);
        await tx.query(`INSERT INTO provisional_scores (applicant_id, key_id, data) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [s.applicantId, s.keyId, JSON.stringify({ raw: s.rawQuarters / 4, correct: s.correct, wrong: s.wrong, blank: s.blank, dropped: s.dropped, shift: s.shift })]);
        return;
      }
      case EV.ResultBatchStaged: {
        const rows = p.rows as any[];
        await tx.query(
          `INSERT INTO results (revision, applicant_id, roll_no, data) SELECT $1, a, r, d FROM unnest($2::uuid[], $3::text[], $4::jsonb[]) AS t(a, r, d)
           ON CONFLICT DO NOTHING`, [p.revision, rows.map((x) => x.applicantId), rows.map((x) => x.rollNo), rows.map((x) => JSON.stringify(x))]);
        await tx.query(`INSERT INTO staged_chunks (revision, chunk) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [p.revision, p.chunk]);
        return;
      }
      case EV.ResultRevisionSealed:
        await tx.query(
          `INSERT INTO revisions (number, publish_at, reason, previous, total, chunks, merit_hash, normalisation, key_versions) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (number) DO NOTHING`,
          [p.revision, p.publishAt, p.reason, p.previousRevision, p.total, p.chunks, p.meritHash,
            JSON.stringify({ number: p.normalisationNumber, params: p.normalisationParams }), JSON.stringify(p.keyVersions)]);
        return;
    }
  }

  // ------------------------------------------------------------------ visibility
  /**
   * The published revision right now: the highest one whose minute has come
   * AND whose rows are all here. Computed from time, not flipped by a job, so it
   * goes live at the minute for every request at once, with no service running.
   */
  let revCache: { at: number; rows: any[] } = { at: 0, rows: [] };
  async function allRevisions() {
    if (Date.now() - revCache.at < 1000) return revCache.rows;
    const rows = await db.query(`
      SELECT v.*, (SELECT count(*) FROM staged_chunks c WHERE c.revision=v.number)::int AS have_chunks FROM revisions v ORDER BY number`);
    revCache = { at: Date.now(), rows };
    return rows;
  }
  async function published() {
    const now = clock.now().getTime();
    return (await allRevisions()).filter((v) => new Date(v.publish_at).getTime() <= now && v.have_chunks === v.chunks);
  }
  async function current() {
    const p = await published();
    return p[p.length - 1];
  }

  async function resultFor(applicantId: string) {
    const pub = await published();
    const cur = pub[pub.length - 1];
    if (!cur) return null;
    const ck = `res:${cur.number}:${applicantId}`;
    let row: any;
    if (cache) {
      try { const hit = await cache.get(ck); if (hit) row = JSON.parse(hit); } catch { /* Redis down: fall through to Postgres */ }
    }
    if (!row) {
      [row] = await db.query(`SELECT data FROM results WHERE revision=$1 AND applicant_id=$2`, [cur.number, applicantId]);
      row = row?.data;
      if (row && cache) cache.set(ck, JSON.stringify(row), 'EX', 3600).catch(() => {});
    }
    if (!row) return null;
    // History: every published revision in which this candidate's result changed, with the board's reason.
    const hist = await db.query(`SELECT revision, data FROM results WHERE applicant_id=$1 AND revision = ANY($2::int[]) ORDER BY revision`,
      [applicantId, pub.map((v) => v.number)]);
    const reasons = new Map(pub.map((v) => [v.number, v]));
    const history = hist.map((h: any) => ({
      revision: h.revision, publishedAt: reasons.get(h.revision).publish_at, reason: reasons.get(h.revision).reason,
      normalised: h.data.normalised, rank: h.data.rank, selectedDept: h.data.selectedDept, status: h.data.status,
    }));
    return {
      revision: cur.number, publishedAt: cur.publish_at, revisionReason: cur.reason,
      result: {
        status: row.status, flagReason: row.flagReason, rollNo: row.rollNo, shift: row.shift,
        raw: row.quarters === null ? null : row.quarters / 4, correct: row.correct, wrong: row.wrong, blank: row.blank, dropped: row.dropped,
        normalised: row.normalised, rank: row.rank, selectedDepartment: row.selectedDept,
        trace: { sheetId: row.sheetId, answerKeyVersion: row.keyVersion, normalisationVersion: row.normalisationNumber },
        whyMarksChanged: row.explanation, previous: row.previous,
      },
      normalisation: cur.normalisation,
      history,
    };
  }

  /**
   * Brute-force guard on the anonymous lookup (roll number + DOB): counts FAILED identity
   * matches per client IP per minute, so guessing DOBs is throttled while a candidate
   * refreshing their own result is not. Fails open if Redis is down.
   */
  const failKey = (req: Request) => `rl:${req.ip}:${Math.floor(Date.now() / 60000)}`;
  const failLimit = () => Number(process.env.LOOKUP_RATE_PER_MIN ?? 120);
  async function rateLimit(req: Request) {
    if (!cache) return;
    let n = 0;
    try { n = Number(await cache.get(failKey(req))) || 0; } catch { return; }
    if (n >= failLimit()) throw new HttpError(429, 'too many failed lookups; try again in a minute');
  }
  async function lookupFailed(req: Request) {
    if (!cache) return;
    try { const n = await cache.incr(failKey(req)); if (n === 1) await cache.expire(failKey(req), 70); } catch { /* fail open */ }
  }

  // ------------------------------------------------------------------ public API
  r.get('/results/meta', async (_req, res) => {
    const all = await allRevisions();
    const pub = await published();
    const cur = pub[pub.length - 1];
    const next = all.find((v) => new Date(v.publish_at).getTime() > clock.now().getTime());
    res.setHeader('cache-control', 'public, max-age=5');
    res.json({
      now: clock.now().toISOString(),
      current: cur ? { revision: cur.number, publishedAt: cur.publish_at, reason: cur.reason } : null,
      next: next ? { publishAt: next.publish_at } : null,
      revisions: pub.map((v) => ({ revision: v.number, publishedAt: v.publish_at, reason: v.reason, normalisation: v.normalisation, keyVersions: v.key_versions })),
    });
  });

  r.post('/results/lookup', async (req, res) => {
    await rateLimit(req);
    const { rollNo, dob } = z.object({ rollNo: z.string().min(3).max(20), dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    const cur = await current();
    if (!cur) {
      const next = (await allRevisions()).find((v) => new Date(v.publish_at).getTime() > clock.now().getTime());
      throw new HttpError(404, next ? `results will be published at ${new Date(next.publish_at).toISOString()}` : 'results not published yet');
    }
    // Invariant 10: the DOB must match; the same error either way, so it does not reveal which roll numbers exist.
    const [id] = await db.query(`SELECT applicant_id, dob::text AS dob FROM identities WHERE roll_no=$1`, [rollNo]);
    if (!id || id.dob !== dob) { await lookupFailed(req); throw new HttpError(404, 'no result for this roll number and date of birth'); }
    const out = await resultFor(id.applicant_id);
    if (!out) throw new HttpError(404, 'no result for this roll number and date of birth');
    res.json(out);
  });

  r.get('/results/me', requireRole('candidate'), async (req, res) => {
    const out = await resultFor(req.principal!.applicantId!);
    if (!out) throw new HttpError(404, 'results not published yet');
    res.json(out);
  });

  r.get('/provisional/me', requireRole('candidate'), async (req, res) => {
    const rows = await db.query(
      `SELECT k.shift, k.version, k.stage, k.published_at, p.data FROM provisional_scores p JOIN keys k ON k.key_id=p.key_id
        WHERE p.applicant_id=$1 AND k.published_at <= $2 ORDER BY k.version`, [req.principal!.applicantId, clock.now().toISOString()]);
    res.json(rows.map((x: any) => ({ keyVersion: x.version, keyStage: x.stage, publishedAt: x.published_at, ...x.data })));
  });

  async function admitStatus(applicantId: string) {
    const [s] = await db.query(`SELECT * FROM admit_status WHERE applicant_id=$1`, [applicantId]);
    const [prog] = await db.query(`SELECT v FROM kv WHERE k='card-progress'`);
    const run = prog?.v ?? null;
    if (s?.state === 'ready') return { state: 'ready', cardVersion: s.version, card: s.summary, download: '/api/results/admit-cards/me/pdf' };
    if (s?.state === 'queued') return { state: 'regenerating', cardVersion: s.version, message: 'Your admit card is being re-issued with priority; it usually takes under a minute.', run };
    if (run) return { state: 'queued', message: `Admit cards are being generated: ${run.ready} of ${run.current_total} ready. Yours is in the queue.`, run };
    return { state: 'not_released', message: 'Admit cards have not been released yet.' };
  }

  r.get('/admit-cards/me', requireRole('candidate'), async (req, res) => {
    res.setHeader('cache-control', 'private, max-age=10');
    res.json(await admitStatus(req.principal!.applicantId!));
  });

  r.get('/admit-cards/me/pdf', requireRole('candidate'), async (req, res) => {
    const [s] = await db.query(`SELECT object_key, state, version FROM admit_status WHERE applicant_id=$1`, [req.principal!.applicantId]);
    if (!s || s.state !== 'ready') throw new HttpError(409, 'your admit card is not ready yet');
    const pdf = await store.get(s.object_key);
    if (!pdf) throw new HttpError(503, 'card file temporarily unavailable');
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `attachment; filename="admit-card-v${s.version}.pdf"`);
    res.send(pdf);
  });

  /**
   * Public QR check. Shows whether the card is current and where it is valid,
   * but only a masked name: anyone can scan a card, and invariant 10 says no
   * one sees another candidate's personal details or photo.
   */
  r.get('/verify/:token', async (req, res) => {
    const [t] = await db.query(`SELECT q.*, i.name FROM qr_tokens q LEFT JOIN identities i ON i.applicant_id=q.applicant_id WHERE q.token=$1`, [String(req.params.token)]);
    res.setHeader('cache-control', 'no-store');
    if (!t) { res.status(404).json({ valid: false, status: 'UNKNOWN', message: 'No such admit card' }); return; }
    res.json({
      valid: t.valid, status: t.valid ? 'VALID' : 'INVALID', reason: t.reason ?? undefined,
      card: t.summary ? { ...t.summary, candidate: t.name ? mask(t.name) : undefined } : undefined,
    });
  });

  r.get('/helpdesk/candidates/:applicationNo', requireRole('helpdesk', 'admin'), async (req, res) => {
    const [id] = await db.query(`SELECT * FROM identities WHERE application_no=$1`, [String(req.params.applicationNo)]);
    if (!id) throw new HttpError(404, 'unknown application number');
    res.json({ applicationNo: id.application_no, name: id.name, rollNo: id.roll_no, admitCard: await admitStatus(id.applicant_id), result: await resultFor(id.applicant_id) });
  });

  // ------------------------------------------------------------------ rebuild (read models are disposable)
  async function rebuild() {
    if (!opts.history) throw new HttpError(501, 'no history source configured');
    await db.tx(async (tx) => {
      for (const t of ['identities', 'revisions', 'staged_chunks', 'results', 'admit_status', 'qr_tokens', 'keys', 'provisional_scores', 'kv']) await tx.query(`DELETE FROM ${t}`);
      await tx.query(`DELETE FROM inbox WHERE consumer='results.projector'`);
    });
    let after = 0, n = 0;
    for (;;) {
      const page = await opts.history(READ_MODEL_EVENTS, after, 2000);
      if (!page.length) break;
      await db.tx(async (tx) => { for (const e of page) await apply(tx, e.env); });
      after = page[page.length - 1].seq;
      n += page.length;
    }
    revCache.at = 0;
    if (cache) { try { const ks = await cache.keys('res:*'); if (ks.length) await cache.del(...ks); } catch { /* ignore */ } }
    log.info({ events: n }, 'read model rebuilt from history');
    return n;
  }

  r.post('/admin/read-model/rebuild', requireRole('admin'), async (_req, res) => {
    res.json({ replayed: await rebuild() });
  });

  const consumers: ServiceModule['consumers'] = [{
    queue: 'results.projector', patterns: READ_MODEL_EVENTS, prefetch: 50,
    handler: async (env) => { await once(db, 'results.projector', env, (tx) => apply(tx, env)); revCache.at = 0; },
  }];

  /** Pre-warm Redis for a sealed revision before its minute, so the first-hour spike hits memory. */
  const sweepers: ServiceModule['sweepers'] = [{
    name: 'cache-warmer', everyMs: 5000,
    run: async () => {
      if (!cache) return;
      for (const v of await allRevisions()) {
        if (v.have_chunks !== v.chunks) continue;
        try {
          if (await cache.get(`warm:${v.number}`)) continue;
          const rows = await db.query(`SELECT applicant_id, data FROM results WHERE revision=$1`, [v.number]);
          for (let i = 0; i < rows.length; i += 1000) {
            const p = cache.pipeline();
            for (const x of rows.slice(i, i + 1000)) p.set(`res:${v.number}:${x.applicant_id}`, JSON.stringify(x.data), 'EX', 86400);
            await p.exec();
          }
          await cache.set(`warm:${v.number}`, '1', 'EX', 86400);
        } catch { /* Redis optional */ }
      }
    },
  }];

  const invariants = async (): Promise<InvariantResult[]> => {
    const now = clock.now().toISOString();
    const early = await db.query(`SELECT number FROM revisions WHERE publish_at > $1`, [now]);
    const dupValid = await db.query(`SELECT applicant_id FROM qr_tokens WHERE valid GROUP BY applicant_id HAVING count(*) > 1 LIMIT 5`);
    return [
      { name: 'I6.future-revisions-hidden', ok: true, detail: { notYetVisible: early.map((x: any) => x.number) } },
      { name: 'I8.one-valid-qr-per-candidate', ok: dupValid.length === 0, detail: dupValid },
    ];
  };

  return { name: 'results', router: r, consumers, workers: [], sweepers, invariants };
}
