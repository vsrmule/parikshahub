import express, { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps, ServiceModule, InvariantResult } from '../../shared/module.js';
import type { Db } from '../../shared/db.js';
import { EV, type Envelope } from '../../shared/events.js';
import { once } from '../../shared/inbox.js';
import { JOBS } from '../../shared/queues.js';
import { HttpError } from '../../shared/http.js';
import { requireRole } from '../../shared/auth.js';
import { sha256 } from '../../shared/hash.js';
import { decodeSheet, readOmr, CorruptSheetError, QUESTIONS } from '../../shared/sheet-format.js';
import { log } from '../../shared/log.js';
import { scoreableFingerprint } from './fingerprint.js';

export const REVIEW_LEASE_MS = 10 * 60_000;

export function scanningModule(d: Deps): ServiceModule {
  const { db, clock, emit, store } = d;
  const r = Router();
  const nowIso = () => clock.now().toISOString();

  const alert = (tx: Db, code: string, message: string, ref: string) =>
    emit.emit(tx, EV.OpsAlert, 1, ref, { code, message, ref, source: 'scanning', severity: 'warning' });

  // ------------------------------------------------------------------ hub uploads
  /**
   * Resumable upload protocol (docs/openapi.yaml):
   *  1. POST /hub/batches with the manifest (sheet ids + sha256). Idempotent.
   *  2. PUT each sheet image. A sheet is durable once this returns 200.
   *  3. After a broken connection: GET /hub/batches/:id lists what is missing; send only that.
   * A sheet is identified by its printed serial; uploading it again (same batch,
   * another batch, another hub) is recorded as a receipt and never re-ingested.
   */
  r.post('/hub/batches', requireRole('hub', 'admin'), async (req, res) => {
    const body = z.object({ batchId: z.string().min(3), sheets: z.array(z.object({ sheetId: z.string(), sha256: z.string().length(64) })).min(1).max(20000) }).parse(req.body);
    const hubId = req.principal!.hubId ?? req.principal!.sub;
    await db.query(
      `INSERT INTO upload_batches (id, hub_id, manifest, expected, status, created_at) VALUES ($1,$2,$3,$4,'open',$5) ON CONFLICT (id) DO NOTHING`,
      [body.batchId, hubId, JSON.stringify(body.sheets), body.sheets.length, nowIso()]);
    res.json(await batchStatus(body.batchId));
  });

  r.get('/hub/batches/:id', requireRole('hub', 'admin'), async (req, res) => {
    res.json(await batchStatus(String(req.params.id)));
  });

  async function batchStatus(batchId: string) {
    const [b] = await db.query(`SELECT * FROM upload_batches WHERE id=$1`, [batchId]);
    if (!b) throw new HttpError(404, 'no such batch');
    const got = new Set((await db.query(`SELECT sheet_id FROM batch_items WHERE batch_id=$1`, [batchId])).map((x: any) => x.sheet_id));
    const missing = (b.manifest as any[]).filter((s) => !got.has(s.sheetId)).map((s) => s.sheetId);
    return { batchId, hubId: b.hub_id, expected: b.expected, received: got.size, duplicates: b.duplicates, status: b.status, missing };
  }

  r.put('/hub/batches/:id/sheets/:sheetId', requireRole('hub', 'admin'), express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    const batchId = String(req.params.id), sheetId = String(req.params.sheetId);
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !body.length) throw new HttpError(400, 'empty body');
    const [b] = await db.query(`SELECT manifest FROM upload_batches WHERE id=$1`, [batchId]);
    if (!b) throw new HttpError(404, 'no such batch');
    const entry = (b.manifest as any[]).find((s) => s.sheetId === sheetId);
    if (!entry) throw new HttpError(400, 'sheet not in batch manifest');
    const hash = sha256(body);
    if (hash !== entry.sha256) throw new HttpError(422, 'body does not match manifest sha256 (partial upload?) — resend', { expected: entry.sha256, got: hash });
    const imageKey = `sheets/${sheetId}/${hash}.bin`;
    // Image first, then the row: a crash in between leaves an orphan object, never a row without an image.
    await store.put(imageKey, body, 'application/octet-stream');
    const out = await db.tx(async (tx) => {
      const ins = await tx.query(
        `INSERT INTO sheets (sheet_id, sha256, image_key, first_batch_id, status, received_at) VALUES ($1,$2,$3,$4,'received',$5)
         ON CONFLICT (sheet_id) DO NOTHING RETURNING sheet_id`, [sheetId, hash, imageKey, batchId, nowIso()]);
      let duplicate = false;
      if (!ins.length) {
        duplicate = true;
        const [existing] = await tx.query(`SELECT sha256 FROM sheets WHERE sheet_id=$1`, [sheetId]);
        if (existing.sha256 !== hash) {
          await alert(tx, 'sheet.conflicting-rescan', `Sheet ${sheetId} uploaded again with different content (batch ${batchId}); first scan kept`, sheetId);
        }
      }
      const item = await tx.query(
        `INSERT INTO batch_items (batch_id, sheet_id, duplicate, received_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING sheet_id`,
        [batchId, sheetId, duplicate, nowIso()]);
      if (item.length) {
        await tx.query(`UPDATE sheets SET receipts = receipts + 1 WHERE sheet_id=$1 AND $2`, [sheetId, duplicate]);
        const [bb] = await tx.query(
          `UPDATE upload_batches SET received = received + 1, duplicates = duplicates + $2::int WHERE id=$1 RETURNING received, expected`, [batchId, duplicate ? 1 : 0]);
        if (bb.received === bb.expected) await tx.query(`UPDATE upload_batches SET status='complete', completed_at=$2 WHERE id=$1`, [batchId, nowIso()]);
      }
      if (!duplicate) {
        await emit.emit(tx, EV.SheetAccepted, 1, sheetId, { sheetId, sha256: hash, imageKey, batchId });
        await emit.job(tx, JOBS.ingest.name, 'sheet.ingest', sheetId, { sheetId });
      }
      return { sheetId, duplicate };
    });
    res.json(out);
  });

  // ------------------------------------------------------------------ attendance
  /** Centres post attendance whenever they get connectivity: late, partial, repeated, out of order. */
  r.post('/attendance', requireRole('centre', 'admin'), async (req, res) => {
    const body = z.object({
      centreId: z.string(), shift: z.number().int(),
      records: z.array(z.object({ rollNo: z.string(), present: z.boolean(), recordedAt: z.string().datetime() })).max(5000),
      final: z.boolean().default(false),
    }).parse(req.body);
    if (req.principal!.role === 'centre' && req.principal!.centreId !== body.centreId) throw new HttpError(403, 'not your centre');
    const changed = await db.tx(async (tx) => {
      let n = 0;
      for (const rec of body.records) n += await applyAttendance(tx, body.centreId, body.shift, rec.rollNo, rec.present, rec.recordedAt);
      if (body.final) {
        await tx.query(`INSERT INTO attendance_closures (centre_id, shift, closed_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [body.centreId, body.shift, nowIso()]);
      }
      return n;
    });
    res.json({ applied: changed, received: body.records.length });
  });

  /** Last-writer-wins on the centre's recorded time; re-evaluates the candidate's sheet if presence changed. */
  async function applyAttendance(tx: Db, centreId: string, shift: number, rollNo: string, present: boolean, recordedAt: string) {
    const [prev] = await tx.query(`SELECT * FROM attendance WHERE roll_no=$1 FOR UPDATE`, [rollNo]);
    if (prev && new Date(prev.recorded_at).getTime() >= new Date(recordedAt).getTime()) return 0; // older or same: ignore
    await tx.query(
      `INSERT INTO attendance (roll_no, centre_id, shift, present, recorded_at, received_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (roll_no) DO UPDATE SET centre_id=$2, shift=$3, present=$4, recorded_at=$5, received_at=$6`,
      [rollNo, centreId, shift, present, recordedAt, nowIso()]);
    if (prev?.present === present) return 1;
    // Presence changed: a read sheet of an absent candidate is flagged (not scored); the reverse unflags it.
    const [sheet] = await tx.query(`SELECT * FROM sheets WHERE roll_no=$1 AND status IN ('read','flagged') AND (flag_reason IS NULL OR flag_reason='absent') FOR UPDATE`, [rollNo]);
    if (sheet && !present && sheet.status === 'read') {
      await tx.query(`UPDATE sheets SET status='flagged', flag_reason='absent' WHERE sheet_id=$1`, [sheet.sheet_id]);
      await emit.emit(tx, EV.SheetFlagged, 1, sheet.sheet_id, { sheetId: sheet.sheet_id, rollNo, shift: sheet.shift, reason: 'absent' });
      await alert(tx, 'sheet.absent-candidate', `Sheet ${sheet.sheet_id} belongs to roll ${rollNo}, marked absent; excluded from scoring`, sheet.sheet_id);
    } else if (sheet && present && sheet.status === 'flagged') {
      const [ro] = await tx.query(`SELECT applicant_id FROM roster WHERE roll_no=$1`, [rollNo]);
      await tx.query(`UPDATE sheets SET status='read', flag_reason=NULL WHERE sheet_id=$1`, [sheet.sheet_id]);
      await emit.emit(tx, EV.SheetUnflagged, 1, sheet.sheet_id, { sheetId: sheet.sheet_id, rollNo, applicantId: ro?.applicant_id, shift: sheet.shift, answers: sheet.answers, imageKey: sheet.image_key, readBy: sheet.read_by });
    }
    return 1;
  }

  // ------------------------------------------------------------------ ingestion (worker)
  async function ingest(sheetId: string) {
    const [s] = await db.query(`SELECT * FROM sheets WHERE sheet_id=$1`, [sheetId]);
    if (!s || s.status !== 'received') return; // duplicate job
    const buf = await store.get(s.image_key);
    if (!buf) throw new Error(`image ${s.image_key} not in object store yet`); // retried with back-off
    let decoded;
    try {
      decoded = decodeSheet(buf);
    } catch (e) {
      if (!(e instanceof CorruptSheetError)) throw e;
      // Scenario 16: a corrupt image is parked and reported; it never blocks the queue behind it.
      await db.tx(async (tx) => {
        const u = await tx.query(`UPDATE sheets SET status='corrupt', flag_reason='corrupt', resolved_at=$2 WHERE sheet_id=$1 AND status='received' RETURNING 1`, [sheetId, nowIso()]);
        if (!u.length) return;
        await emit.emit(tx, EV.SheetFlagged, 1, sheetId, { sheetId, rollNo: null, shift: null, reason: 'corrupt' });
        await alert(tx, 'sheet.corrupt', `Sheet ${sheetId} image is corrupt (${(e as Error).message}); rescan needed`, sheetId);
      });
      return;
    }
    const omr = readOmr(decoded);
    await db.tx(async (tx) => {
      const [cur] = await tx.query(`SELECT status FROM sheets WHERE sheet_id=$1 FOR UPDATE`, [sheetId]);
      if (cur.status !== 'received') return;
      await tx.query(`UPDATE sheets SET shift=$2 WHERE sheet_id=$1`, [sheetId, decoded.shift]);
      if (!omr.rollNo || omr.ambiguous.length) {
        await toReview(tx, sheetId, !omr.rollNo ? 'roll_unreadable' : 'ambiguous_marks', omr.ambiguous, decoded.shift);
        return;
      }
      await resolve(tx, sheetId, omr.rollNo, omr.answers, 'omr');
    });
  }

  async function toReview(tx: Db, sheetId: string, reason: string, ambiguous: number[], shift: number | null) {
    await tx.query(`UPDATE sheets SET status='needs_review' WHERE sheet_id=$1`, [sheetId]);
    await tx.query(`INSERT INTO review_tasks (sheet_id, reason, ambiguous, status, created_at) VALUES ($1,$2,$3,'open',$4) ON CONFLICT (sheet_id) DO NOTHING`,
      [sheetId, reason, JSON.stringify(ambiguous), nowIso()]);
    await emit.emit(tx, EV.SheetNeedsReview, 1, sheetId, { sheetId, reason, ambiguous, shift });
  }

  /** Final reading of a sheet (by OMR or a person). Decides read vs flagged. */
  async function resolve(tx: Db, sheetId: string, rollNo: string, answers: string, readBy: 'omr' | 'human') {
    const [ro] = await tx.query(`SELECT * FROM roster WHERE roll_no=$1`, [rollNo]);
    if (!ro) {
      if (readBy === 'omr') return toReview(tx, sheetId, 'unknown_roll', [], null);
      return flag(tx, sheetId, rollNo, null, 'unknown_roll');
    }
    const [other] = await tx.query(`SELECT sheet_id FROM sheets WHERE roll_no=$1 AND sheet_id<>$2 AND status IN ('read','flagged')`, [rollNo, sheetId]);
    if (other) return flag(tx, sheetId, rollNo, ro.shift, 'duplicate_roll');
    const [att] = await tx.query(`SELECT present FROM attendance WHERE roll_no=$1`, [rollNo]);
    await tx.query(`UPDATE sheets SET roll_no=$2, shift=$3, answers=$4, read_by=$5, resolved_at=$6 WHERE sheet_id=$1`, [sheetId, rollNo, ro.shift, answers, readBy, nowIso()]);
    if (att && !att.present) return flag(tx, sheetId, rollNo, ro.shift, 'absent');
    await tx.query(`UPDATE sheets SET status='read' WHERE sheet_id=$1`, [sheetId]);
    const [s] = await tx.query(`SELECT image_key, sha256 FROM sheets WHERE sheet_id=$1`, [sheetId]);
    await emit.emit(tx, EV.SheetRead, 1, sheetId, { sheetId, rollNo, applicantId: ro.applicant_id, shift: ro.shift, answers, readBy, imageKey: s.image_key, sha256: s.sha256 });
  }

  async function flag(tx: Db, sheetId: string, rollNo: string | null, shift: number | null, reason: string) {
    await tx.query(`UPDATE sheets SET status='flagged', flag_reason=$2, roll_no=coalesce($3, roll_no), shift=coalesce($4, shift), resolved_at=$5 WHERE sheet_id=$1`,
      [sheetId, reason, rollNo, shift, nowIso()]);
    await emit.emit(tx, EV.SheetFlagged, 1, sheetId, { sheetId, rollNo, shift, reason });
    await alert(tx, `sheet.${reason}`, `Sheet ${sheetId} (roll ${rollNo ?? '?'}) flagged: ${reason}`, sheetId);
  }

  // ------------------------------------------------------------------ human review
  r.post('/review/claim', requireRole('reviewer', 'admin'), async (req, res) => {
    const who = req.principal!.sub;
    const task = await db.tx(async (tx) => {
      const [t] = await tx.query(
        `SELECT sheet_id FROM review_tasks WHERE status='open' AND (lease_until IS NULL OR lease_until < $1)
          ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [nowIso()]);
      if (!t) return null;
      await tx.query(`UPDATE review_tasks SET claimed_by=$2, lease_until=$3 WHERE sheet_id=$1`, [t.sheet_id, who, new Date(clock.now().getTime() + REVIEW_LEASE_MS).toISOString()]);
      return t.sheet_id as string;
    });
    if (!task) { res.json({ task: null }); return; }
    res.json({ task: await reviewView(task) });
  });

  r.get('/review/tasks/:sheetId', requireRole('reviewer', 'admin'), async (req, res) => {
    res.json(await reviewView(String(req.params.sheetId)));
  });

  r.get('/review/summary', requireRole('reviewer', 'admin', 'controller'), async (_req, res) => {
    res.json(await db.query(`SELECT reason, status, count(*)::int n FROM review_tasks GROUP BY 1,2 ORDER BY 1,2`));
  });

  async function reviewView(sheetId: string) {
    const [t] = await db.query(`SELECT * FROM review_tasks WHERE sheet_id=$1`, [sheetId]);
    if (!t) throw new HttpError(404, 'no such task');
    const [s] = await db.query(`SELECT image_key FROM sheets WHERE sheet_id=$1`, [sheetId]);
    const img = decodeSheet((await store.get(s.image_key))!);
    const omr = readOmr(img);
    return { sheetId, reason: t.reason, status: t.status, ambiguous: t.ambiguous, rollNo: img.rollNo, shift: img.shift, omrAnswers: omr.answers, bubbles: img.bubbles };
  }

  r.post('/review/tasks/:sheetId', requireRole('reviewer', 'admin'), async (req, res) => {
    const body = z.object({ rollNo: z.string().min(1), answers: z.string().length(QUESTIONS).regex(/^[ABCD\-*]+$/) }).parse(req.body);
    const sheetId = String(req.params.sheetId);
    await db.tx(async (tx) => {
      const [t] = await tx.query(`SELECT * FROM review_tasks WHERE sheet_id=$1 FOR UPDATE`, [sheetId]);
      if (!t) throw new HttpError(404, 'no such task');
      if (t.status === 'done') throw new HttpError(409, 'already reviewed');
      await tx.query(`UPDATE review_tasks SET status='done', done_at=$2, claimed_by=$3 WHERE sheet_id=$1`, [sheetId, nowIso(), req.principal!.sub]);
      await resolve(tx, sheetId, body.rollNo, body.answers, 'human');
    });
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------ status & own sheet
  r.get('/admin/scanning/status', requireRole('controller', 'admin', 'reviewer'), async (_req, res) => {
    res.json({
      sheets: await db.query(`SELECT status, flag_reason, count(*)::int n FROM sheets GROUP BY 1,2 ORDER BY 1,2`),
      batches: await db.query(`SELECT status, count(*)::int n, sum(duplicates)::int duplicates FROM upload_batches GROUP BY 1`),
      shifts: await Promise.all([1, 2, 3].map(shiftReadiness)),
    });
  });

  /** Invariant 10: a candidate sees only their own sheet. */
  r.get('/sheets/mine', requireRole('candidate'), async (req, res) => {
    const [ro] = await db.query(`SELECT roll_no FROM roster WHERE applicant_id=$1`, [req.principal!.applicantId]);
    if (!ro) throw new HttpError(404, 'no roll number yet');
    const [s] = await db.query(`SELECT sheet_id, status, flag_reason, answers, read_by, image_key FROM sheets WHERE roll_no=$1 AND status IN ('read','flagged')`, [ro.roll_no]);
    if (!s) throw new HttpError(404, 'no sheet on record yet');
    const img = await store.get(s.image_key);
    res.json({ sheetId: s.sheet_id, status: s.status, flagReason: s.flag_reason, answers: s.answers, readBy: s.read_by, bubbles: img ? decodeSheet(img).bubbles : null });
  });

  /**
   * When must scoring wait? Per-sheet raw scores never wait. A shift's
   * statistics (mean, SD) and therefore normalisation and publication wait
   * until the shift is closed: every centre has closed attendance, no sheet is
   * unread or in review, and every present candidate has a resolved sheet.
   */
  async function shiftReadiness(shift: number) {
    const [x] = await db.query(`
      SELECT (SELECT count(DISTINCT centre_id) FROM roster WHERE shift=$1)::int AS centres,
             (SELECT count(*) FROM attendance_closures WHERE shift=$1)::int AS centres_closed,
             (SELECT count(*) FROM sheets WHERE status='received')::int AS unread_any_shift,
             (SELECT count(*) FROM sheets WHERE status='needs_review' AND (shift=$1 OR shift IS NULL))::int AS in_review,
             (SELECT count(*) FROM attendance a WHERE a.shift=$1 AND a.present AND NOT EXISTS
                (SELECT 1 FROM sheets s WHERE s.roll_no=a.roll_no AND s.status IN ('read','flagged')))::int AS present_without_sheet`, [shift]);
    const ready = x.centres > 0 && x.centres_closed >= x.centres && x.unread_any_shift === 0 && x.in_review === 0 && x.present_without_sheet === 0;
    return { shift, ...x, ready };
  }

  async function closeShifts() {
    for (const shift of [1, 2, 3]) {
      const st = await shiftReadiness(shift);
      if (!st.ready) continue;
      await db.tx(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock($1)`, [7700 + shift]);
        const rows = await tx.query(`SELECT sheet_id, answers FROM sheets WHERE shift=$1 AND status='read'`, [shift]);
        const fp = scoreableFingerprint(rows.map((x: any) => ({ sheetId: x.sheet_id, answers: x.answers })));
        const [prev] = await tx.query(`SELECT * FROM shift_closures WHERE shift=$1`, [shift]);
        if (prev?.fingerprint === fp) return;
        const version = (prev?.version ?? 0) + 1;
        await tx.query(`INSERT INTO shift_closures (shift, version, fingerprint, closed_at) VALUES ($1,$2,$3,$4)
                        ON CONFLICT (shift) DO UPDATE SET version=$2, fingerprint=$3, closed_at=$4`, [shift, version, fp, nowIso()]);
        const [f] = await tx.query(`SELECT count(*)::int n FROM sheets WHERE shift=$1 AND status IN ('flagged','corrupt')`, [shift]);
        await emit.emit(tx, EV.ShiftScanClosed, 1, String(shift), { shift, version, scoreable: rows.length, flagged: f.n, fingerprint: fp });
        log.info({ shift, version, scoreable: rows.length }, 'shift scanning closed');
      });
    }
  }

  // ------------------------------------------------------------------ consumers / workers / sweepers
  const consumers: ServiceModule['consumers'] = [{
    queue: 'scanning.events',
    patterns: [EV.SeatAssigned],
    handler: async (env: Envelope) => {
      const p = env.payload;
      await once(db, 'scanning.events', env, async (tx) => {
        // Out-of-order safe: an older assignment event never overwrites a newer one.
        await tx.query(`INSERT INTO roster (roll_no, applicant_id, centre_id, shift, assigned_at) VALUES ($1,$2,$3,$4,$5)
                        ON CONFLICT (roll_no) DO UPDATE SET centre_id=$3, shift=$4, assigned_at=$5 WHERE roster.assigned_at < $5`,
          [p.rollNo, p.applicantId, p.centreId, p.shift, env.occurredAt]);
      });
    },
  }];

  const workers: ServiceModule['workers'] = [{
    queue: JOBS.ingest.name, patterns: [], prefetch: 16,
    handler: async (env) => ingest(env.payload.sheetId),
  }];

  const sweepers: ServiceModule['sweepers'] = [
    { name: 'shift-closer', everyMs: 5000, run: closeShifts },
    {
      // Safety net: a sheet stuck in 'received' (lost job) is re-queued. Ingest is idempotent.
      name: 'ingest-requeue', everyMs: 60_000,
      run: async () => db.tx(async (tx) => {
        const rows = await tx.query(`SELECT sheet_id FROM sheets WHERE status='received' AND received_at < $1 LIMIT 1000`, [new Date(clock.now().getTime() - 5 * 60_000).toISOString()]);
        for (const x of rows) await emit.job(tx, JOBS.ingest.name, 'sheet.ingest', x.sheet_id, { sheetId: x.sheet_id }, { id: randomUUID() });
        return rows.length;
      }),
    },
  ];

  const invariants = async (): Promise<InvariantResult[]> => {
    const lost = await db.query(`SELECT bi.sheet_id FROM batch_items bi LEFT JOIN sheets s ON s.sheet_id=bi.sheet_id WHERE s.sheet_id IS NULL LIMIT 5`);
    const dupRoll = await db.query(`SELECT roll_no FROM sheets WHERE status='read' GROUP BY roll_no HAVING count(*) > 1 LIMIT 5`);
    const absentRead = await db.query(`SELECT s.sheet_id FROM sheets s JOIN attendance a ON a.roll_no=s.roll_no WHERE s.status='read' AND NOT a.present LIMIT 5`);
    return [
      { name: 'I4.no-sheet-lost', ok: lost.length === 0, detail: lost },
      { name: 'I4.one-scoreable-sheet-per-roll', ok: dupRoll.length === 0, detail: dupRoll },
      { name: 'S15.absent-never-scoreable', ok: absentRead.length === 0, detail: absentRead },
    ];
  };

  return { name: 'scanning', router: r, consumers, workers, sweepers, invariants };
}
