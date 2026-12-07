import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps, ServiceModule, InvariantResult } from '../../shared/module.js';
import type { Db } from '../../shared/db.js';
import { EV, type Envelope } from '../../shared/events.js';
import { once } from '../../shared/inbox.js';
import { JOBS, PRIORITY } from '../../shared/queues.js';
import { HttpError } from '../../shared/http.js';
import { requireRole } from '../../shared/auth.js';
import { canonical, sha256 } from '../../shared/hash.js';
import { QUESTIONS } from '../../shared/sheet-format.js';
import { publicationModule } from './publication.js';
import { scoreSheet, type AnswerKey, type SheetScore } from './engine.js';

export const RESCORE_BATCH = () => parseInt(process.env.RESCORE_BATCH ?? '500', 10);
/** Which shape of SheetScored this producer emits (scenario 17: old and new producers side by side). */
let alternate = 0;
const SHEET_SCORED_VERSION = () => {
  // In-process only: 'mixed' stands in for an old (v1) and a new (v2) worker both consuming the queue.
  if (process.env.SHEET_SCORED_VERSION === 'mixed') return (alternate++ % 2) + 1;
  return parseInt(process.env.SHEET_SCORED_VERSION ?? '2', 10);
};

/** Test hook for crash injection inside a scoring transaction (scenario 11). */
export const faults: { midBatch?: () => Promise<void> | void } = {};

const keyInput = z.object({
  shift: z.number().int().min(1).max(3),
  stage: z.enum(['provisional', 'final']),
  questions: z.array(z.object({ q: z.number().int(), accept: z.array(z.enum(['A', 'B', 'C', 'D'])), dropped: z.boolean().default(false) })).length(QUESTIONS),
  reason: z.string().min(3),
  notes: z.record(z.string(), z.string()).default({}),
  objectionDeadline: z.string().datetime().optional(),
});

export async function keysOf(tx: Db, shift: number) {
  return tx.query(`SELECT * FROM answer_keys WHERE shift=$1 ORDER BY version`, [shift]);
}
export const finalKeyOf = (keys: any[]) => [...keys].reverse().find((k) => k.stage === 'final');
export const provisionalKeyOf = (keys: any[]) => [...keys].reverse().find((k) => k.stage === 'provisional');

export function scoringModule(d: Deps): ServiceModule {
  const { db, clock, emit } = d;
  const r = Router();
  const nowIso = () => clock.now().toISOString();

  /** Score sheets against one key. Idempotent: (sheet, key) is a primary key. Emits only for new scores. */
  async function scoreAgainst(tx: Db, key: any, sheetRows: any[]) {
    if (!sheetRows.length) return 0;
    const computed = sheetRows.map((s) => ({ s, sc: scoreSheet(s.answers, key.questions as AnswerKey) }));
    const inserted = await tx.query(
      `INSERT INTO sheet_scores (sheet_id, key_id, applicant_id, shift, answers_sha, correct, wrong, blank, dropped, quarters, outcomes, scored_at)
       SELECT t.sheet_id, $1::uuid, t.applicant_id, $2::int, t.sha, t.c, t.w, t.b, t.d, t.q, t.o, $3::timestamptz
         FROM unnest($4::text[], $5::uuid[], $6::text[], $7::int[], $8::int[], $9::int[], $10::int[], $11::int[], $12::text[])
              AS t(sheet_id, applicant_id, sha, c, w, b, d, q, o)
       ON CONFLICT (sheet_id, key_id) DO NOTHING RETURNING sheet_id`,
      [key.id, key.shift, nowIso(), computed.map((x) => x.s.sheet_id), computed.map((x) => x.s.applicant_id), computed.map((x) => sha256(x.s.answers)),
        computed.map((x) => x.sc.correct), computed.map((x) => x.sc.wrong), computed.map((x) => x.sc.blank), computed.map((x) => x.sc.dropped),
        computed.map((x) => x.sc.quarters), computed.map((x) => x.sc.outcomes)]);
    const fresh = new Set(inserted.map((x: any) => x.sheet_id));
    const v = SHEET_SCORED_VERSION();
    await emit.emitMany(tx, EV.SheetScored, v, computed.filter((x) => fresh.has(x.s.sheet_id))
      .map(({ s, sc }) => ({ key: s.sheet_id, payload: sheetScoredPayload(v, s, key, sc) })));
    return fresh.size;
  }

  function sheetScoredPayload(v: number, s: any, key: any, sc: SheetScore) {
    const v1 = { sheetId: s.sheet_id, applicantId: s.applicant_id, rollNo: s.roll_no, shift: key.shift, keyId: key.id, score: sc.quarters / 4, correct: sc.correct, wrong: sc.wrong, blank: sc.blank };
    if (v === 1) return v1;
    return { ...v1, keyVersion: key.version, keyStage: key.stage, rawQuarters: sc.quarters, dropped: sc.dropped, outcomes: sc.outcomes };
  }

  async function enqueueRescore(tx: Db, key: any, priority: number) {
    const ids = (await tx.query(`SELECT sheet_id FROM sheets WHERE shift=$1 AND scoreable ORDER BY sheet_id`, [key.shift])).map((x: any) => x.sheet_id);
    for (let i = 0, b = RESCORE_BATCH(); i < ids.length; i += b) {
      await emit.job(tx, JOBS.scoring.name, 'score.batch', key.id, { keyId: key.id, sheetIds: ids.slice(i, i + b) }, { priority });
    }
    return ids.length;
  }

  /** Objection outcome follows from the keys: upheld if the final key drops the question or newly accepts the claimed answer. */
  function decide(o: any, prov: any, fin: any) {
    const p = (prov.questions as AnswerKey)[o.question_no - 1];
    const f = (fin.questions as AnswerKey)[o.question_no - 1];
    return f.dropped || (f.accept.includes(o.claimed_answer) && !p.accept.includes(o.claimed_answer));
  }

  async function decideObjections(tx: Db, shift: number, fin: any, onlyId?: string) {
    const prov = provisionalKeyOf(await keysOf(tx, shift));
    if (!prov) return;
    const pending = await tx.query(
      `SELECT * FROM objections WHERE shift=$1 AND status='pending' ${onlyId ? 'AND id=$2' : ''} FOR UPDATE`, onlyId ? [shift, onlyId] : [shift]);
    for (const o of pending) {
      const upheld = decide(o, prov, fin);
      await tx.query(`UPDATE objections SET status=$2, decided_by_key=$3 WHERE id=$1`, [o.id, upheld ? 'upheld' : 'rejected', fin.id]);
      await emit.emit(tx, EV.ObjectionDecided, 1, o.id, { objectionId: o.id, applicantId: o.applicant_id, shift, questionNo: o.question_no, upheld, keyId: fin.id, keyVersion: fin.version });
    }
  }

  // ------------------------------------------------------------------ answer keys (subject experts)
  r.post('/expert/keys', requireRole('expert', 'admin'), async (req, res) => {
    const input = keyInput.parse(req.body);
    const out = await db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [9100 + input.shift]);
      const keys = await keysOf(tx, input.shift);
      const prev = keys[keys.length - 1];
      const prov = provisionalKeyOf(keys);
      if (input.stage === 'provisional' && finalKeyOf(keys)) throw new HttpError(409, 'a final key exists; publish a new final version instead');
      if (input.stage === 'final') {
        if (!prov) throw new HttpError(409, 'publish a provisional key first');
        if (prov.objection_deadline && clock.now() < new Date(prov.objection_deadline)) throw new HttpError(409, 'objection window still open', { closesAt: prov.objection_deadline });
      }
      if (input.stage === 'provisional' && !input.objectionDeadline) throw new HttpError(400, 'objectionDeadline required for a provisional key');
      const questions: AnswerKey = input.questions.map((q, i) => ({ q: i + 1, accept: [...q.accept].sort(), dropped: q.dropped }));
      const changes = prev ? questions.flatMap((q, i) => {
        const p = (prev.questions as AnswerKey)[i];
        if (canonical(p) === canonical(q)) return [];
        return [{ q: q.q, from: p, to: q, note: input.notes[String(q.q)] ?? '' }];
      }) : [];
      const key = {
        id: randomUUID(), shift: input.shift, version: (prev?.version ?? 0) + 1, stage: input.stage, questions, reason: input.reason, changes,
        published_at: nowIso(), objection_deadline: input.stage === 'provisional' ? input.objectionDeadline : null,
      };
      await tx.query(
        `INSERT INTO answer_keys (id, shift, version, stage, questions, reason, changes, published_at, objection_deadline) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [key.id, key.shift, key.version, key.stage, JSON.stringify(questions), key.reason, JSON.stringify(changes), key.published_at, key.objection_deadline]);
      await emit.emit(tx, EV.AnswerKeyPublished, 1, key.id, {
        keyId: key.id, shift: key.shift, version: key.version, stage: key.stage, questions, reason: key.reason, changes,
        publishedAt: key.published_at, objectionDeadline: key.objection_deadline,
      });
      if (key.stage === 'final') await decideObjections(tx, key.shift, key);
      // Saga step 1 -> 2: re-scoring jobs leave with the key, in the same transaction.
      const sheets = await enqueueRescore(tx, key, key.stage === 'final' ? PRIORITY.urgent : PRIORITY.bulk);
      return { keyId: key.id, version: key.version, changedQuestions: changes.length, sheetsToScore: sheets };
    });
    res.status(201).json(out);
  });

  r.get('/keys/:shift', async (req, res) => {
    res.json(await db.query(
      `SELECT id, shift, version, stage, questions, reason, changes, published_at, objection_deadline FROM answer_keys WHERE shift=$1 ORDER BY version`, [Number(req.params.shift)]));
  });

  r.get('/expert/objections/summary', requireRole('expert', 'admin'), async (req, res) => {
    res.json(await db.query(
      `SELECT shift, question_no, claimed_answer, status, count(*)::int n FROM objections ${req.query.shift ? 'WHERE shift=$1' : ''}
        GROUP BY 1,2,3,4 ORDER BY 1,2,3`, req.query.shift ? [Number(req.query.shift)] : []));
  });

  r.post('/admin/departments', requireRole('admin'), async (req, res) => {
    const items = z.array(z.object({ id: z.string(), name: z.string(), vacancies: z.number().int().min(0) })).parse(req.body.departments);
    for (const it of items) await db.query(`INSERT INTO departments (id, name, vacancies) VALUES ($1,$2,$3) ON CONFLICT (id) DO UPDATE SET name=$2, vacancies=$3`, [it.id, it.name, it.vacancies]);
    res.json({ count: items.length });
  });

  // ------------------------------------------------------------------ consumers
  const consumers: ServiceModule['consumers'] = [{
    queue: 'scoring.events',
    patterns: [EV.ApplicantRegistered, EV.SeatAssigned, EV.SheetRead, EV.SheetUnflagged, EV.SheetFlagged, EV.ObjectionPaid, EV.ShiftScanClosed],
    handler: async (env: Envelope) => {
      const p = env.payload;
      await once(db, 'scoring.events', env, async (tx) => {
        switch (env.type) {
          case EV.ApplicantRegistered:
            await tx.query(`INSERT INTO candidates (applicant_id, application_no, name, dob, dept_prefs) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
              [p.applicantId, p.applicationNo, p.name, p.dob, p.deptPrefs]);
            return;
          case EV.SeatAssigned: {
            const u = await tx.query(`UPDATE candidates SET roll_no=$2, shift=$3 WHERE applicant_id=$1 RETURNING 1`, [p.applicantId, p.rollNo, p.shift]);
            if (!u.length) throw new Error('candidate not known yet'); // registration event still in flight: retry with back-off
            return;
          }
          case EV.SheetRead:
          case EV.SheetUnflagged: {
            // Newer facts win; an older event that arrives late is ignored.
            const up = await tx.query(
              `INSERT INTO sheets (sheet_id, applicant_id, roll_no, shift, answers, image_key, sha256, read_by, scoreable, flag_reason, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,NULL,$9)
               ON CONFLICT (sheet_id) DO UPDATE SET applicant_id=$2, roll_no=$3, shift=$4, answers=$5, image_key=coalesce($6, sheets.image_key),
                 sha256=coalesce($7, sheets.sha256), read_by=$8, scoreable=true, flag_reason=NULL, updated_at=$9
               WHERE sheets.updated_at < $9 RETURNING *`,
              [p.sheetId, p.applicantId, p.rollNo, p.shift, p.answers, p.imageKey ?? null, p.sha256 ?? null, p.readBy, env.occurredAt]);
            if (!up.length) return;
            // A sheet read after keys were published (e.g. after human review) is scored against each key now.
            for (const k of await keysOf(tx, p.shift)) await scoreAgainst(tx, k, up);
            return;
          }
          case EV.SheetFlagged:
            if (!p.sheetId) return;
            await tx.query(
              `INSERT INTO sheets (sheet_id, roll_no, shift, scoreable, flag_reason, updated_at) VALUES ($1,$2,$3,false,$4,$5)
               ON CONFLICT (sheet_id) DO UPDATE SET scoreable=false, flag_reason=$4, updated_at=$5 WHERE sheets.updated_at < $5`,
              [p.sheetId, p.rollNo, p.shift, p.reason, env.occurredAt]);
            if (p.rollNo) await tx.query(`UPDATE sheets s SET applicant_id=c.applicant_id FROM candidates c WHERE s.sheet_id=$1 AND c.roll_no=$2 AND s.applicant_id IS NULL`, [p.sheetId, p.rollNo]);
            return;
          case EV.ObjectionPaid: {
            await tx.query(`INSERT INTO objections (id, applicant_id, shift, question_no, claimed_answer, reason, status) VALUES ($1,$2,$3,$4,$5,$6,'pending') ON CONFLICT DO NOTHING`,
              [p.objectionId, p.applicantId, p.shift, p.questionNo, p.claimedAnswer, p.reason ?? '']);
            const fin = finalKeyOf(await keysOf(tx, p.shift));
            if (fin) await decideObjections(tx, p.shift, fin, p.objectionId); // payment confirmed after the final key: decide now
            return;
          }
          case EV.ShiftScanClosed:
            await tx.query(`INSERT INTO scan_closures (shift, version, fingerprint, scoreable) VALUES ($1,$2,$3,$4)
                            ON CONFLICT (shift) DO UPDATE SET version=$2, fingerprint=$3, scoreable=$4 WHERE scan_closures.version < $2`,
              [p.shift, p.version, p.fingerprint, p.scoreable]);
            return;
        }
      });
    },
  }];

  // ------------------------------------------------------------------ workers
  const workers: ServiceModule['workers'] = [{
    queue: JOBS.scoring.name, patterns: [], prefetch: 2,
    handler: async (env) => {
      // One transaction per batch of 500: a crash mid-batch rolls it all back and the batch is redelivered.
      await db.tx(async (tx) => {
        const [key] = await tx.query(`SELECT * FROM answer_keys WHERE id=$1`, [env.payload.keyId]);
        if (!key) throw new Error('unknown key');
        const sheets = await tx.query(`SELECT * FROM sheets WHERE sheet_id = ANY($1::text[]) AND scoreable`, [env.payload.sheetIds]);
        await scoreAgainst(tx, key, sheets);
        await faults.midBatch?.();
      });
    },
  }];

  const pub = publicationModule(d, r);

  const invariants = async (): Promise<InvariantResult[]> => {
    const multiScore = await db.query(`SELECT sheet_id, key_id FROM sheet_scores GROUP BY 1,2 HAVING count(*) > 1`);
    return [
      { name: 'I4.never-scored-twice', ok: multiScore.length === 0, detail: multiScore },
      ...(await pub.invariants()),
    ];
  };

  return { name: 'scoring', router: r, consumers, workers, sweepers: pub.sweepers, invariants };
}

