import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps, ServiceModule, InvariantResult } from '../../shared/module.js';
import type { Db } from '../../shared/db.js';
import { EV, type Envelope } from '../../shared/events.js';
import { once } from '../../shared/inbox.js';
import { JOBS } from '../../shared/queues.js';
import { HttpError } from '../../shared/http.js';
import { requireRole, signToken } from '../../shared/auth.js';
import { hashPassword, checkPassword } from '../../shared/password.js';
import { canonical, hmacVerify } from '../../shared/hash.js';
import type { PaymentGateway, GatewayStatus } from '../../shared/vendors.js';
import { log } from '../../shared/log.js';

export const EXAM_FEE_PAISE = 50_000;
export const OBJECTION_FEE_PAISE = 10_000;
const WAIVED_CATEGORIES = new Set(['SC', 'ST', 'PWD', 'EWS']);

export interface RegistrationConfig {
  callbackUrl: string;    // where the gateway posts callbacks
  gatewaySecret: string;  // HMAC secret shared with the gateway
}

const applicantInput = z.object({
  name: z.string().min(1).max(200),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(10).max(15),
  email: z.string().email(),
  category: z.string().default('GEN'),
  districtPrefs: z.array(z.string()).length(3),
  deptPrefs: z.array(z.string()).default([]),
  groundFloor: z.boolean().default(false),
  scribe: z.boolean().default(false),
  password: z.string().min(4),
  appliedAt: z.string().datetime().optional(), // honoured only for admin bulk import
  applicationNo: z.string().optional(),
});

export function registrationModule(d: Deps, gw: PaymentGateway, cfg: RegistrationConfig): ServiceModule {
  const { db, clock, emit } = d;
  const r = Router();

  // ------------------------------------------------------------------ applicants
  async function register(tx: Db, input: z.infer<typeof applicantInput>, trustedTime: boolean, passwordHash?: string) {
    const id = randomUUID();
    const appliedAt = trustedTime && input.appliedAt ? new Date(input.appliedAt) : clock.now();
    const applicationNo = (trustedTime && input.applicationNo) || `SSRB${appliedAt.getUTCFullYear()}${id.slice(0, 8).toUpperCase()}`;
    const waived = WAIVED_CATEGORIES.has(input.category.toUpperCase()) || input.groundFloor || input.scribe;
    await tx.query(
      `INSERT INTO applicants (id, application_no, name, dob, phone, email, category, district_prefs, dept_prefs,
         ground_floor, scribe, applied_at, fee_status, password_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [id, applicationNo, input.name, input.dob, input.phone, input.email, input.category.toUpperCase(), input.districtPrefs, input.deptPrefs,
        input.groundFloor, input.scribe, appliedAt.toISOString(), waived ? 'waived' : 'unpaid', passwordHash ?? hashPassword(input.password)]);
    const pub = { applicantId: id, applicationNo, name: input.name, dob: input.dob, phone: input.phone, email: input.email,
      districtPrefs: input.districtPrefs, deptPrefs: input.deptPrefs, groundFloor: input.groundFloor, scribe: input.scribe,
      appliedAt: appliedAt.toISOString(), category: input.category.toUpperCase() };
    await emit.emit(tx, EV.ApplicantRegistered, 1, id, pub);
    if (waived) await emit.emit(tx, EV.FeeConfirmed, 1, id, { applicantId: id, waived: true, paymentId: null, amountPaise: 0 });
    return { id, applicationNo, waived };
  }

  r.post('/applicants', async (req, res) => {
    const input = applicantInput.parse(req.body);
    const out = await db.tx((tx) => register(tx, input, false));
    res.status(201).json({ ...out, token: signToken({ sub: out.id, role: 'candidate', applicantId: out.id }) });
  });

  /** Bulk import for demo data / scale tests (admin only). */
  r.post('/admin/applicants/bulk', requireRole('admin'), async (req, res) => {
    const items = z.array(applicantInput).max(5000).parse(req.body.applicants);
    // Bulk demo/scale data: one password hash per distinct password in the batch, not one scrypt per applicant.
    const hashes = new Map<string, string>();
    const hashFor = (pw: string) => { if (!hashes.has(pw)) hashes.set(pw, hashPassword(pw)); return hashes.get(pw)!; };
    const out = await db.tx(async (tx) => {
      const ids = [];
      for (const it of items) {
        const exists = it.applicationNo ? await tx.query(`SELECT id FROM applicants WHERE application_no=$1`, [it.applicationNo]) : [];
        if (exists.length) { ids.push(exists[0].id); continue; } // idempotent re-import
        ids.push((await register(tx, it, true, hashFor(it.password))).id);
      }
      return ids;
    });
    res.json({ count: out.length });
  });

  r.post('/auth/login', async (req, res) => {
    const { applicationNo, password } = z.object({ applicationNo: z.string(), password: z.string() }).parse(req.body);
    const [a] = await db.query(`SELECT id, password_hash FROM applicants WHERE application_no=$1`, [applicationNo]);
    if (!a || !checkPassword(password, a.password_hash)) throw new HttpError(401, 'invalid credentials');
    res.json({ token: signToken({ sub: a.id, role: 'candidate', applicantId: a.id }), applicantId: a.id });
  });

  r.get('/applicants/me', requireRole('candidate'), async (req, res) => {
    const [a] = await db.query(
      `SELECT id, application_no, name, dob::text, phone, email, category, district_prefs, ground_floor, scribe, applied_at,
              fee_status, photo_version, roll_no, shift FROM applicants WHERE id=$1`, [req.principal!.applicantId]);
    if (!a) throw new HttpError(404, 'not found');
    res.json(a);
  });

  r.get('/applicants/lookup', requireRole('helpdesk', 'admin'), async (req, res) => {
    const q = String(req.query.applicationNo ?? '');
    const [a] = await db.query(`SELECT id, application_no, name, fee_status, roll_no, shift, photo_version FROM applicants WHERE application_no=$1`, [q]);
    if (!a) throw new HttpError(404, 'not found');
    res.json(a);
  });

  /** Photo change: new object, new version, one event. Allocation regenerates only this card, urgently. */
  r.put('/applicants/me/photo', requireRole('candidate'), async (req, res) => {
    const { imageBase64 } = z.object({ imageBase64: z.string().min(10) }).parse(req.body);
    const id = req.principal!.applicantId!;
    const out = await db.tx(async (tx) => {
      const [a] = await tx.query(`UPDATE applicants SET photo_version = photo_version + 1 WHERE id=$1 RETURNING photo_version`, [id]);
      if (!a) throw new HttpError(404, 'not found');
      const key = `photos/${id}/v${a.photo_version}.jpg`;
      await d.store.put(key, Buffer.from(imageBase64, 'base64'), 'image/jpeg');
      await tx.query(`UPDATE applicants SET photo_key=$1 WHERE id=$2`, [key, id]);
      await emit.emit(tx, EV.ApplicantPhotoUpdated, 1, id, { applicantId: id, photoKey: key, photoVersion: a.photo_version });
      return { photoVersion: a.photo_version };
    });
    res.json(out);
  });

  // ------------------------------------------------------------------ payments
  /**
   * Apply what the gateway told us (callback or status query). Rules:
   *  - a gateway event id is applied once (gateway_events PK);
   *  - succeeded is terminal; a late "succeeded" after "failed" is accepted
   *    because the money was really taken, and then reconciled below;
   *  - the first success per fee/objection is the one that counts; any other
   *    success is a duplicate charge and gets exactly one refund.
   */
  async function applyGatewayStatus(tx: Db, ref: string, status: GatewayStatus, source: string, eventId: string | null, raw: unknown) {
    if (eventId) {
      const ins = await tx.query(
        `INSERT INTO gateway_events (event_id, gateway_ref, status, source, received_at, raw) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT DO NOTHING RETURNING event_id`, [eventId, ref, status, source, clock.now().toISOString(), JSON.stringify(raw ?? {})]);
      if (!ins.length) return 'duplicate';
    }
    const [att] = await tx.query(`SELECT * FROM payment_attempts WHERE gateway_ref=$1 FOR UPDATE`, [ref]);
    if (!att) return 'unknown_ref';
    if (status !== 'succeeded' && status !== 'failed') {
      await tx.query(`UPDATE payment_attempts SET last_checked_at=$1 WHERE id=$2`, [clock.now().toISOString(), att.id]);
      return 'no_change';
    }
    if (att.status === 'succeeded' || att.status === status) return 'no_change';
    await tx.query(`UPDATE payment_attempts SET status=$1, resolved_at=$2, last_checked_at=$2 WHERE id=$3`, [status, clock.now().toISOString(), att.id]);
    if (status === 'succeeded') await settle(tx, att);
    return status;
  }

  async function settle(tx: Db, att: any) {
    if (att.purpose === 'exam_fee') {
      const won = await tx.query(
        `UPDATE applicants SET fee_status='paid', fee_payment_id=$1 WHERE id=$2 AND fee_status='unpaid' AND fee_payment_id IS NULL RETURNING id`,
        [att.id, att.applicant_id]);
      if (won.length) {
        await emit.emit(tx, EV.FeeConfirmed, 1, att.applicant_id, { applicantId: att.applicant_id, waived: false, paymentId: att.id, amountPaise: att.amount_paise });
      } else {
        await requestRefund(tx, att, 'duplicate_charge');
      }
    } else {
      const won = await tx.query(`UPDATE objections SET status='filed', payment_id=$1 WHERE id=$2 AND payment_id IS NULL RETURNING *`, [att.id, att.objection_id]);
      if (won.length) {
        const o = won[0];
        await emit.emit(tx, EV.ObjectionPaid, 1, o.id, { objectionId: o.id, applicantId: o.applicant_id, shift: o.shift, questionNo: o.question_no, claimedAnswer: o.claimed_answer, reason: o.reason });
      } else {
        await requestRefund(tx, att, 'duplicate_charge');
      }
    }
  }

  async function requestRefund(tx: Db, att: any, reason: string) {
    const id = randomUUID();
    const ins = await tx.query(
      `INSERT INTO refunds (id, payment_id, reason, amount_paise, status, created_at) VALUES ($1,$2,$3,$4,'requested',$5)
       ON CONFLICT (payment_id) DO NOTHING RETURNING id`, [id, att.id, reason, att.amount_paise, clock.now().toISOString()]);
    if (ins.length) await emit.job(tx, JOBS.refunds.name, 'refund.requested', att.id, { refundId: id }, { id });
  }

  async function reconcile(ref: string) {
    let st: GatewayStatus = 'unknown';
    try { st = await gw.status(ref); } catch (e) { log.warn({ ref, err: (e as Error).message }, 'status query failed'); }
    await db.tx((tx) => applyGatewayStatus(tx, ref, st, 'status_query', null, { st }));
    return st;
  }

  /**
   * Start or resume a payment. Never opens a second attempt while one is
   * pending: a candidate who retries after a timeout gets the same attempt,
   * after we ask the gateway what happened to it.
   */
  async function startPayment(applicantId: string, purpose: 'exam_fee' | 'objection', objectionId: string | null, amount: number) {
    const openSql = purpose === 'exam_fee'
      ? `SELECT * FROM payment_attempts WHERE applicant_id=$1 AND purpose='exam_fee' AND status='pending'`
      : `SELECT * FROM payment_attempts WHERE objection_id=$1 AND purpose='objection' AND status='pending'`;
    const openKey = purpose === 'exam_fee' ? applicantId : objectionId;
    let [open] = await db.query(openSql, [openKey]);
    if (open) {
      await reconcile(open.gateway_ref);
      [open] = await db.query(openSql, [openKey]);
      if (open) return { paymentId: open.id, status: 'pending', gatewayRef: open.gateway_ref, resumed: true };
    }
    const att = await db.tx(async (tx) => {
      if (purpose === 'exam_fee') {
        const [a] = await tx.query(`SELECT fee_status FROM applicants WHERE id=$1 FOR UPDATE`, [applicantId]);
        if (!a) throw new HttpError(404, 'applicant not found');
        if (a.fee_status !== 'unpaid') return { already: a.fee_status };
      } else {
        const [o] = await tx.query(`SELECT status FROM objections WHERE id=$1 FOR UPDATE`, [objectionId]);
        if (o.status !== 'awaiting_payment') return { already: o.status };
      }
      const id = randomUUID();
      const ref = `PH-${id}`;
      try {
        await tx.query(
          `INSERT INTO payment_attempts (id, applicant_id, purpose, objection_id, amount_paise, gateway_ref, status, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)`, [id, applicantId, purpose, objectionId, amount, ref, clock.now().toISOString()]);
      } catch (e: any) {
        if (e?.code === '23505') throw new HttpError(409, 'a payment is already in progress');
        throw e;
      }
      return { id, ref };
    });
    if ('already' in att) return { status: att.already };
    let checkoutUrl: string | undefined;
    try {
      checkoutUrl = (await gw.initiate(att.ref, amount, cfg.callbackUrl)).checkoutUrl;
    } catch (e) {
      // Timeout or error: the attempt stays pending; the reconciler and the
      // callback decide it. We never open a new attempt meanwhile.
      log.warn({ ref: att.ref, err: (e as Error).message }, 'gateway initiate failed; attempt left pending');
    }
    return { paymentId: att.id, status: 'pending', gatewayRef: att.ref, checkoutUrl };
  }

  r.post('/payments/exam-fee', requireRole('candidate'), async (req, res) => {
    res.json(await startPayment(req.principal!.applicantId!, 'exam_fee', null, EXAM_FEE_PAISE));
  });

  /**
   * Offline fee (bank challan) reconciliation by Finance. Goes through exactly the
   * same settle path as a gateway success, so the "charged once" rules apply. Also
   * how demo/scale data is loaded without 9 lakh gateway round trips.
   */
  r.post('/admin/payments/offline', requireRole('finance', 'admin'), async (req, res) => {
    const { applicationNos } = z.object({ applicationNos: z.array(z.string()).max(5000) }).parse(req.body);
    let settled = 0;
    await db.tx(async (tx) => {
      for (const no of applicationNos) {
        const [a] = await tx.query(`SELECT id FROM applicants WHERE application_no=$1`, [no]);
        if (!a) continue;
        const ref = `CHALLAN-${no}`;
        await tx.query(
          `INSERT INTO payment_attempts (id, applicant_id, purpose, amount_paise, gateway_ref, status, created_at)
           VALUES ($1,$2,'exam_fee',$3,$4,'pending',$5) ON CONFLICT (gateway_ref) DO NOTHING`, [randomUUID(), a.id, EXAM_FEE_PAISE, ref, clock.now().toISOString()]);
        if ((await applyGatewayStatus(tx, ref, 'succeeded', 'challan', `challan:${no}`, { no })) === 'succeeded') settled++;
      }
    });
    res.json({ settled });
  });

  r.get('/payments/mine', requireRole('candidate'), async (req, res) => {
    const rows = await db.query(
      `SELECT p.id, p.purpose, p.objection_id, p.amount_paise, p.status, p.created_at, p.resolved_at, r.status AS refund_status, r.reason AS refund_reason
         FROM payment_attempts p LEFT JOIN refunds r ON r.payment_id = p.id WHERE p.applicant_id=$1 ORDER BY p.created_at`, [req.principal!.applicantId]);
    res.json(rows);
  });

  /** Gateway callback. Signed (HMAC over canonical JSON); may arrive twice, late, or contradict a status query. */
  r.post('/payments/callback', async (req, res) => {
    const sig = req.header('x-gateway-signature') ?? '';
    if (!hmacVerify(cfg.gatewaySecret, canonical(req.body), sig)) throw new HttpError(401, 'bad signature');
    const body = z.object({ eventId: z.string(), ref: z.string(), status: z.enum(['succeeded', 'failed', 'pending']) }).passthrough().parse(req.body);
    const outcome = await db.tx((tx) => applyGatewayStatus(tx, body.ref, body.status, 'callback', body.eventId, body));
    res.json({ ok: true, outcome });
  });

  // ------------------------------------------------------------------ objections
  r.post('/objections', requireRole('candidate'), async (req, res) => {
    const input = z.object({ questionNo: z.number().int().min(1).max(150), claimedAnswer: z.string().regex(/^[A-D]$/), reason: z.string().max(1000).default('') }).parse(req.body);
    const applicantId = req.principal!.applicantId!;
    const [a] = await db.query(`SELECT shift FROM applicants WHERE id=$1`, [applicantId]);
    if (!a?.shift) throw new HttpError(409, 'no seat allocated yet');
    const [w] = await db.query(`SELECT * FROM objection_windows WHERE shift=$1`, [a.shift]);
    const now = clock.now();
    if (!w || now < new Date(w.opens_at) || now >= new Date(w.closes_at)) throw new HttpError(409, 'objection window is not open');
    let [o] = await db.query(`SELECT * FROM objections WHERE applicant_id=$1 AND shift=$2 AND question_no=$3`, [applicantId, a.shift, input.questionNo]);
    if (!o) {
      [o] = await db.query(
        `INSERT INTO objections (id, applicant_id, shift, question_no, claimed_answer, reason, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'awaiting_payment',$7) ON CONFLICT DO NOTHING RETURNING *`,
        [randomUUID(), applicantId, a.shift, input.questionNo, input.claimedAnswer, input.reason, now.toISOString()]);
      if (!o) [o] = await db.query(`SELECT * FROM objections WHERE applicant_id=$1 AND shift=$2 AND question_no=$3`, [applicantId, a.shift, input.questionNo]);
    }
    const pay = await startPayment(applicantId, 'objection', o.id, OBJECTION_FEE_PAISE);
    res.status(201).json({ objectionId: o.id, objectionStatus: o.status, payment: pay });
  });

  r.get('/objections/mine', requireRole('candidate'), async (req, res) => {
    res.json(await db.query(
      `SELECT o.*, r.status AS refund_status FROM objections o LEFT JOIN refunds r ON r.payment_id = o.payment_id
        WHERE o.applicant_id=$1 ORDER BY question_no`, [req.principal!.applicantId]));
  });

  r.get('/admin/finance/summary', requireRole('finance', 'admin'), async (_req, res) => {
    const [s] = await db.query(`
      SELECT (SELECT count(*) FROM applicants WHERE fee_status='paid')::int AS fees_paid,
             (SELECT count(*) FROM applicants WHERE fee_status='waived')::int AS fees_waived,
             (SELECT count(*) FROM payment_attempts WHERE status='pending')::int AS payments_pending,
             (SELECT count(*) FROM refunds WHERE reason='duplicate_charge')::int AS duplicate_charges_refunded,
             (SELECT count(*) FROM refunds WHERE reason='objection_upheld')::int AS objection_refunds,
             (SELECT count(*) FROM refunds WHERE status='requested')::int AS refunds_in_flight,
             (SELECT count(*) FROM objections WHERE status IN ('filed','upheld','rejected'))::int AS objections_paid`);
    res.json(s);
  });

  // ------------------------------------------------------------------ consumers
  const consumers: ServiceModule['consumers'] = [{
    queue: 'registration.events',
    patterns: [EV.ObjectionDecided, EV.AnswerKeyPublished, EV.SeatAssigned],
    handler: async (env: Envelope) => {
      await once(db, 'registration.events', env, async (tx) => {
        const p = env.payload;
        if (env.type === EV.ObjectionDecided) {
          // Idempotent per objection: status moves out of 'filed' once; refund row is unique per payment.
          const [o] = await tx.query(
            `UPDATE objections SET status=$1 WHERE id=$2 AND status='filed' RETURNING *`, [p.upheld ? 'upheld' : 'rejected', p.objectionId]);
          if (o && p.upheld) {
            const [att] = await tx.query(`SELECT * FROM payment_attempts WHERE id=$1`, [o.payment_id]);
            await requestRefund(tx, att, 'objection_upheld');
          }
        } else if (env.type === EV.AnswerKeyPublished && p.stage === 'provisional') {
          await tx.query(
            `INSERT INTO objection_windows (shift, key_id, opens_at, closes_at) VALUES ($1,$2,$3,$4)
             ON CONFLICT (shift) DO UPDATE SET key_id=EXCLUDED.key_id, opens_at=EXCLUDED.opens_at, closes_at=EXCLUDED.closes_at`,
            [p.shift, p.keyId, p.publishedAt, p.objectionDeadline]);
        } else if (env.type === EV.SeatAssigned) {
          await tx.query(`UPDATE applicants SET roll_no=$1, shift=$2 WHERE id=$3`, [p.rollNo, p.shift, p.applicantId]);
        }
      });
    },
  }];

  // ------------------------------------------------------------------ workers
  const workers: ServiceModule['workers'] = [{
    queue: JOBS.refunds.name,
    patterns: [],
    prefetch: 20,
    handler: async (env) => {
      const [rf] = await db.query(
        `SELECT r.*, p.gateway_ref, p.purpose, p.objection_id, p.applicant_id FROM refunds r JOIN payment_attempts p ON p.id = r.payment_id WHERE r.id=$1`, [env.payload.refundId]);
      if (!rf || rf.status === 'completed') return;
      // Gateway is idempotent on the refund id: a retry after a crash here cannot pay out twice.
      const { refundRef } = await gw.refund(rf.id, rf.gateway_ref, rf.amount_paise);
      await db.tx(async (tx) => {
        const done = await tx.query(`UPDATE refunds SET status='completed', gateway_refund_ref=$1, completed_at=$2 WHERE id=$3 AND status='requested' RETURNING id`,
          [refundRef, clock.now().toISOString(), rf.id]);
        if (!done.length) return;
        await emit.emit(tx, rf.reason === 'objection_upheld' ? EV.ObjectionRefunded : EV.PaymentRefunded, 1, rf.applicant_id,
          { refundId: rf.id, applicantId: rf.applicant_id, paymentId: rf.payment_id, objectionId: rf.objection_id, reason: rf.reason, amountPaise: rf.amount_paise });
      });
    },
  }];

  // ------------------------------------------------------------------ sweepers
  const sweepers: ServiceModule['sweepers'] = [{
    name: 'payment-reconciler',
    everyMs: 15_000,
    run: async () => {
      // Pending attempts older than 2 min, not checked in the last minute: ask the gateway.
      const now = clock.now().getTime();
      const rows = await db.query(
        `SELECT gateway_ref FROM payment_attempts WHERE status='pending' AND created_at < $1
           AND (last_checked_at IS NULL OR last_checked_at < $2) ORDER BY created_at LIMIT 200`,
        [new Date(now - 120_000).toISOString(), new Date(now - 60_000).toISOString()]);
      for (const row of rows) await reconcile(row.gateway_ref);
      return rows.length;
    },
  }];

  const invariants = async (): Promise<InvariantResult[]> => {
    const overcharged = await db.query(`
      SELECT p.applicant_id, count(*) FILTER (WHERE p.status='succeeded') AS charged,
             count(r.id) AS refunded
        FROM payment_attempts p LEFT JOIN refunds r ON r.payment_id = p.id
       WHERE p.purpose='exam_fee' GROUP BY p.applicant_id
      HAVING count(*) FILTER (WHERE p.status='succeeded') - count(r.id) > 1`);
    const objectionDoubles = await db.query(`
      SELECT p.objection_id FROM payment_attempts p LEFT JOIN refunds r ON r.payment_id = p.id
       WHERE p.purpose='objection' GROUP BY p.objection_id
      HAVING count(*) FILTER (WHERE p.status='succeeded') - count(r.id) FILTER (WHERE r.reason='duplicate_charge') > 1`);
    const upheldRefunds = await db.query(`
      SELECT o.id, count(r.id) AS n FROM objections o LEFT JOIN refunds r ON r.payment_id = o.payment_id AND r.reason='objection_upheld'
       WHERE o.status IN ('upheld','rejected') GROUP BY o.id, o.status
      HAVING (o.status='upheld' AND count(r.id) <> 1) OR (o.status='rejected' AND count(r.id) <> 0)`);
    return [
      { name: 'I1.fee-charged-at-most-once', ok: overcharged.length === 0, detail: overcharged.slice(0, 5) },
      { name: 'I1.objection-charged-at-most-once', ok: objectionDoubles.length === 0, detail: objectionDoubles.slice(0, 5) },
      { name: 'I1.upheld-refunded-exactly-once', ok: upheldRefunds.length === 0, detail: upheldRefunds.slice(0, 5) },
    ];
  };

  return { name: 'registration', router: r, consumers, workers, sweepers, invariants };
}
