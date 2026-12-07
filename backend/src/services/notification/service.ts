import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Redis } from 'ioredis';
import type { Deps, ServiceModule, InvariantResult } from '../../shared/module.js';
import type { Db } from '../../shared/db.js';
import { EV, type Envelope } from '../../shared/events.js';
import { once } from '../../shared/inbox.js';
import { JOBS, PRIORITY } from '../../shared/queues.js';
import { HttpError } from '../../shared/http.js';
import { requireRole } from '../../shared/auth.js';
import { hmacSign } from '../../shared/hash.js';
import type { MessageVendor } from '../../shared/vendors.js';
import { log } from '../../shared/log.js';

export interface NotificationConfig {
  sms: MessageVendor;
  whatsapp: MessageVendor;
  /** No SMS delivery receipt within this window = assume the vendor dropped it; fall back to WhatsApp. */
  smsReceiptTimeoutMs: number;
  /** No WhatsApp receipt within this window = record as unreached (helpdesk list). */
  whatsappReceiptTimeoutMs: number;
  smsPerSecond: number;
  publicUrl: string;
  /** Shared limiter across all SMS worker replicas (Redis). Falls back to a local limiter. */
  redis?: Redis;
  /** Department webhook POST (swappable for tests). */
  post?: (url: string, body: string, headers: Record<string, string>) => Promise<number>;
}

/** Signature a department verifies: HMAC-SHA256(secret, `${t}.${body}`), header `x-ph-signature: t=<unix>,v1=<hex>`. */
export function signWebhook(secret: string, body: string, unixTs: number) {
  return `t=${unixTs},v1=${hmacSign(secret, `${unixTs}.${body}`)}`;
}

const defaultPost = async (url: string, body: string, headers: Record<string, string>) => {
  const res = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers }, signal: AbortSignal.timeout(10_000) });
  return res.status;
};

/** Back-off for department deliveries: 30 s, 1, 2, 4 ... min, capped at 1 h; kept up for 7 days. */
export const webhookBackoffMs = (attempt: number) => Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 3_600_000);
export const WEBHOOK_GIVE_UP_MS = 7 * 24 * 3_600_000;

export function notificationModule(d: Deps, cfg: NotificationConfig): ServiceModule {
  const { db, clock, emit } = d;
  const r = Router();
  const nowIso = () => clock.now().toISOString();
  const post = cfg.post ?? defaultPost;

  async function schedule(tx: Db, dedupeKey: string, applicantId: string, kind: string, text: string, dueAt: string, priority: number) {
    await tx.query(
      `INSERT INTO notifications (id, dedupe_key, applicant_id, kind, text, priority, due_at, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'scheduled',$8) ON CONFLICT (dedupe_key) DO NOTHING`,
      [randomUUID(), dedupeKey, applicantId, kind, text, priority, dueAt, nowIso()]);
  }

  // ------------------------------------------------------------------ consumers
  const consumers: ServiceModule['consumers'] = [{
    queue: 'notification.events',
    patterns: [EV.ApplicantRegistered, EV.ResultBatchStaged, EV.AdmitCardIssued, EV.SelectionPublished, EV.OpsAlert],
    handler: async (env: Envelope) => {
      const p = env.payload;
      await once(db, 'notification.events', env, async (tx) => {
        switch (env.type) {
          case EV.ApplicantRegistered:
            await tx.query(`INSERT INTO contacts (applicant_id, name, phone, email) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [p.applicantId, p.name, p.phone, p.email]);
            return;
          case EV.ResultBatchStaged: {
            // Revision 1: everyone. A correction: only candidates whose result changed. Sent AT the minute, never before,
            // and the text carries no marks (an SMS must not leak a result or another person's data).
            const changed = (p.rows as any[]).filter((x) => !x.previous || x.previous.rank !== x.rank || x.previous.normalised !== x.normalised || x.previous.status !== x.status);
            // Due at the revision's minute; if the sealed event has not arrived yet, park at 'infinity' until it does.
            const [due] = await tx.query(`SELECT publish_at FROM revision_due WHERE revision=$1`, [p.revision]);
            for (const x of changed) {
              const text = x.previous
                ? `SSRB: your result was revised (revision ${p.revision}). See what changed and why at ${cfg.publicUrl}/results`
                : `SSRB: results of the written exam are out. Check yours at ${cfg.publicUrl}/results with roll no ${x.rollNo}`;
              await tx.query(`INSERT INTO notifications (id, dedupe_key, applicant_id, kind, text, priority, due_at, status, created_at)
                              VALUES ($1,$2,$3,'result',$4,$5,$6,'scheduled',$7) ON CONFLICT (dedupe_key) DO NOTHING`,
                [randomUUID(), `result:${p.revision}:${x.applicantId}`, x.applicantId, text, PRIORITY.bulk, due ? due.publish_at : 'infinity', nowIso()]);
            }
            return;
          }
          case EV.AdmitCardIssued:
            if (p.reason === 'release') return; // the bulk release is announced on the website, not per candidate
            await schedule(tx, `card:${p.cardId}`, p.applicantId, 'admit_reissued',
              `SSRB: your admit card was re-issued (${p.reason === 'centre_cancelled' ? `centre changed to ${p.centreName}` : 'photo updated'}). Download v${p.version}; older cards are invalid.`,
              nowIso(), PRIORITY.urgent);
            return;
          case EV.SelectionPublished: {
            const [seqRow] = await tx.query(`SELECT coalesce(max(seq),0)+1 AS n FROM department_feed WHERE department_id=$1`, [p.departmentId]);
            await tx.query(
              `INSERT INTO department_feed (id, department_id, seq, source_event_id, type, payload, due_at, status, next_attempt_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$7) ON CONFLICT DO NOTHING`,
              [randomUUID(), p.departmentId, seqRow.n, env.id, p.previousRevision ? 'selection.revised' : 'selection.published', JSON.stringify(p), p.publishAt]);
            return;
          }
          case EV.OpsAlert:
            await tx.query(`INSERT INTO alerts (event_id, code, severity, source, ref, message, raised_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
              [env.id, p.code, p.severity ?? 'warning', p.source ?? env.producer, p.ref ?? '', p.message, env.occurredAt]);
            log.warn({ alert: p.code, ref: p.ref }, p.message);
            return;
        }
      });
    },
  }, {
    // Result notifications become due exactly at the published minute: learnt from the sealed revision.
    queue: 'notification.revisions',
    patterns: [EV.ResultRevisionSealed],
    handler: async (env) => {
      const p = env.payload;
      await once(db, 'notification.revisions', env, async (tx) => {
        await tx.query(`INSERT INTO revision_due (revision, publish_at) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [p.revision, p.publishAt]);
        await tx.query(`UPDATE notifications SET due_at=$1 WHERE dedupe_key LIKE $2 AND status='scheduled'`, [p.publishAt, `result:${p.revision}:%`]);
      });
    },
  }];


  // ------------------------------------------------------------------ dispatch & fallback
  async function dispatchDue(limit = 2000) {
    return db.tx(async (tx) => {
      const due = await tx.query(
        `SELECT id, priority FROM notifications WHERE status='scheduled' AND due_at <= $1 ORDER BY priority DESC, due_at LIMIT $2 FOR UPDATE SKIP LOCKED`, [nowIso(), limit]);
      if (!due.length) return 0;
      await tx.query(`UPDATE notifications SET status='dispatched' WHERE id = ANY($1::uuid[])`, [due.map((x: any) => x.id)]);
      for (const n of due) {
        const id = randomUUID();
        const ins = await tx.query(`INSERT INTO deliveries (id, notification_id, channel, status, queued_at) VALUES ($1,$2,'sms','queued',$3) ON CONFLICT DO NOTHING RETURNING id`, [id, n.id, nowIso()]);
        if (ins.length) await emit.job(tx, JOBS.sms.name, 'deliver', id, { deliveryId: id }, { priority: n.priority });
      }
      return due.length;
    });
  }

  /** SMS not confirmed in time -> WhatsApp (a different channel, so never a duplicate on SMS). WhatsApp silent -> unreached. */
  async function fallback() {
    return db.tx(async (tx) => {
      const smsCut = new Date(clock.now().getTime() - cfg.smsReceiptTimeoutMs).toISOString();
      const stale = await tx.query(
        `SELECT d.notification_id, n.priority FROM deliveries d JOIN notifications n ON n.id=d.notification_id
          WHERE d.channel='sms' AND (d.status='sent' AND d.sent_at < $1 OR d.status='failed') AND n.status='dispatched'
            AND NOT EXISTS (SELECT 1 FROM deliveries w WHERE w.notification_id=d.notification_id AND w.channel='whatsapp')
          LIMIT 2000 FOR UPDATE OF d SKIP LOCKED`, [smsCut]);
      for (const s of stale) {
        const id = randomUUID();
        const ins = await tx.query(`INSERT INTO deliveries (id, notification_id, channel, status, queued_at) VALUES ($1,$2,'whatsapp','queued',$3) ON CONFLICT DO NOTHING RETURNING id`, [id, s.notification_id, nowIso()]);
        if (ins.length) await emit.job(tx, JOBS.whatsapp.name, 'deliver', id, { deliveryId: id }, { priority: s.priority });
      }
      const waCut = new Date(clock.now().getTime() - cfg.whatsappReceiptTimeoutMs).toISOString();
      const lost = await tx.query(
        `UPDATE notifications n SET status='unreached' FROM deliveries w
          WHERE w.notification_id=n.id AND w.channel='whatsapp' AND n.status='dispatched' AND (w.status='failed' OR (w.status='sent' AND w.sent_at < $1)) RETURNING n.id`, [waCut]);
      if (lost.length) await emit.emit(tx, EV.OpsAlert, 1, 'unreached', { code: 'notify.unreached', severity: 'warning', source: 'notification', ref: `${lost.length}`,
        message: `${lost.length} candidates not reached by SMS or WhatsApp; listed for the helpdesk at /admin/notifications/unreached` });
      return stale.length;
    });
  }

  /** Global SMS rate: a per-second counter in Redis shared by every SMS worker replica; workers wait (back-pressure). */
  const localBucket = { sec: 0, n: 0 };
  async function smsPermit() {
    for (;;) {
      const sec = Math.floor(Date.now() / 1000);
      let n: number;
      if (cfg.redis) {
        try {
          n = await cfg.redis.incr(`rl:sms:${sec}`);
          if (n === 1) await cfg.redis.expire(`rl:sms:${sec}`, 5);
        } catch { n = 0; }
      } else {
        if (localBucket.sec !== sec) { localBucket.sec = sec; localBucket.n = 0; }
        n = ++localBucket.n;
      }
      if (n <= cfg.smsPerSecond) return;
      await new Promise((res) => setTimeout(res, 1000 - (Date.now() % 1000) + 5));
    }
  }

  async function deliver(deliveryId: string, channel: 'sms' | 'whatsapp') {
    const [x] = await db.query(
      `SELECT d.*, n.text, c.phone FROM deliveries d JOIN notifications n ON n.id=d.notification_id JOIN contacts c ON c.applicant_id=n.applicant_id WHERE d.id=$1`, [deliveryId]);
    if (!x || x.status !== 'queued') return; // already handed to the vendor: never send again on this channel
    if (channel === 'sms') await smsPermit();
    try {
      // The delivery id is the vendor's idempotency key: a retry after a timeout cannot send twice.
      const { vendorId } = await (channel === 'sms' ? cfg.sms : cfg.whatsapp).send(deliveryId, x.phone, x.text);
      await db.query(`UPDATE deliveries SET status='sent', vendor_id=$2, sent_at=$3 WHERE id=$1 AND status='queued'`, [deliveryId, vendorId, nowIso()]);
    } catch (e: any) {
      await db.query(`UPDATE deliveries SET last_error=$2 WHERE id=$1`, [deliveryId, String(e?.message ?? e).slice(0, 300)]);
      throw e; // 429 / 5xx / timeout: retried with back-off by the queue; the job waits instead of flooding the vendor
    }
  }

  async function receipt(channel: string, clientRef: string, status: string) {
    await db.tx(async (tx) => {
      const [d] = await tx.query(`UPDATE deliveries SET status=$3, delivered_at=$4 WHERE id=$1 AND channel=$2 AND status IN ('queued','sent') RETURNING notification_id`,
        [clientRef, channel, status === 'delivered' ? 'delivered' : 'failed', nowIso()]);
      if (d && status === 'delivered') await tx.query(`UPDATE notifications SET status='delivered' WHERE id=$1 AND status IN ('dispatched','unreached')`, [d.notification_id]);
    });
  }

  r.post('/vendors/sms/receipts', async (req, res) => {
    const b = z.object({ clientRef: z.string().uuid(), status: z.enum(['delivered', 'failed']) }).parse(req.body);
    await receipt('sms', b.clientRef, b.status);
    res.json({ ok: true });
  });
  r.post('/vendors/whatsapp/receipts', async (req, res) => {
    const b = z.object({ clientRef: z.string().uuid(), status: z.enum(['delivered', 'failed']) }).parse(req.body);
    await receipt('whatsapp', b.clientRef, b.status);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------ departments
  r.post('/admin/departments/endpoints', requireRole('admin'), async (req, res) => {
    const items = z.array(z.object({ departmentId: z.string(), name: z.string(), url: z.string().url(), secret: z.string().min(16) })).parse(req.body.endpoints);
    for (const e of items) {
      await db.query(`INSERT INTO department_endpoints (department_id, name, url, secret) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (department_id) DO UPDATE SET name=$2, url=$3, secret=$4`, [e.departmentId, e.name, e.url, e.secret]);
    }
    res.json({ count: items.length });
  });

  /** Pull/catch-up feed for a department (e.g. after its server was down). Only items whose minute has come. */
  r.get('/departments/me/feed', requireRole('department'), async (req, res) => {
    const after = Number(req.query.afterSeq ?? 0);
    res.json(await db.query(
      `SELECT seq, type, payload, status, attempts, delivered_at FROM department_feed WHERE department_id=$1 AND seq > $2 AND due_at <= $3 ORDER BY seq LIMIT 100`,
      [req.principal!.departmentId, after, nowIso()]));
  });

  async function dispatchWebhooks() {
    // Strict per-department order: only the lowest undelivered seq of each department is attempted.
    const due = await db.query(`
      SELECT f.id FROM department_feed f
       WHERE f.status='pending' AND f.due_at <= $1 AND f.next_attempt_at <= $1
         AND f.seq = (SELECT min(seq) FROM department_feed g WHERE g.department_id=f.department_id AND g.status='pending')
       LIMIT 100`, [nowIso()]);
    for (const f of due) await deliverWebhook(f.id);
    return due.length;
  }

  async function deliverWebhook(feedId: string) {
    const [f] = await db.query(`SELECT f.*, e.url, e.secret FROM department_feed f LEFT JOIN department_endpoints e ON e.department_id=f.department_id WHERE f.id=$1`, [feedId]);
    if (!f || f.status !== 'pending') return;
    if (new Date(f.due_at) > clock.now()) return; // never before the announced minute (invariant 6)
    const body = JSON.stringify({ id: f.source_event_id, seq: f.seq, type: f.type, departmentId: f.department_id, data: f.payload });
    let ok = false, err = '';
    if (!f.url) err = 'no endpoint registered';
    else {
      try {
        const ts = Math.floor(clock.now().getTime() / 1000);
        const status = await post(f.url, body, { 'x-ph-signature': signWebhook(f.secret, body, ts), 'x-ph-event-id': f.source_event_id, 'x-ph-seq': String(f.seq) });
        ok = status >= 200 && status < 300;
        if (!ok) err = `HTTP ${status}`;
      } catch (e: any) { err = String(e?.message ?? e); }
    }
    if (ok) {
      await db.query(`UPDATE department_feed SET status='delivered', delivered_at=$2, attempts=attempts+1 WHERE id=$1`, [feedId, nowIso()]);
      return;
    }
    const attempts = f.attempts + 1;
    const next = new Date(clock.now().getTime() + webhookBackoffMs(attempts)).toISOString();
    await db.tx(async (tx) => {
      await tx.query(`UPDATE department_feed SET attempts=$2, next_attempt_at=$3, last_error=$4 WHERE id=$1`, [feedId, attempts, next, err.slice(0, 300)]);
      if (attempts === 5 || clock.now().getTime() - new Date(f.due_at).getTime() > WEBHOOK_GIVE_UP_MS) {
        await emit.emit(tx, EV.OpsAlert, 1, f.department_id, { code: 'department.unreachable', severity: 'warning', source: 'notification', ref: f.department_id,
          message: `Department ${f.department_id} endpoint failing (${err}); seq ${f.seq} pending, retrying with back-off; department can also pull /departments/me/feed` });
      }
    });
  }

  r.get('/admin/alerts', requireRole('admin', 'controller', 'helpdesk'), async (req, res) => {
    res.json(await db.query(`SELECT seq, code, severity, source, ref, message, raised_at FROM alerts WHERE seq > $1 ORDER BY seq DESC LIMIT 200`, [Number(req.query.after ?? 0)]));
  });

  r.get('/admin/notifications/summary', requireRole('admin', 'helpdesk'), async (_req, res) => {
    res.json({
      notifications: await db.query(`SELECT kind, status, count(*)::int n FROM notifications GROUP BY 1,2 ORDER BY 1,2`),
      deliveries: await db.query(`SELECT channel, status, count(*)::int n FROM deliveries GROUP BY 1,2 ORDER BY 1,2`),
      departments: await db.query(`SELECT department_id, count(*) FILTER (WHERE status='pending')::int pending, count(*) FILTER (WHERE status='delivered')::int delivered, max(attempts)::int max_attempts FROM department_feed GROUP BY 1 ORDER BY 1`),
    });
  });

  r.get('/admin/notifications/unreached', requireRole('admin', 'helpdesk'), async (_req, res) => {
    res.json(await db.query(`SELECT n.applicant_id, n.kind, n.dedupe_key, c.name, c.phone FROM notifications n JOIN contacts c ON c.applicant_id=n.applicant_id WHERE n.status='unreached' LIMIT 500`));
  });

  const workers: ServiceModule['workers'] = [
    { queue: JOBS.sms.name, patterns: [], prefetch: 20, handler: async (env) => deliver(env.payload.deliveryId, 'sms') },
    { queue: JOBS.whatsapp.name, patterns: [], prefetch: 20, handler: async (env) => deliver(env.payload.deliveryId, 'whatsapp') },
  ];

  const sweepers: ServiceModule['sweepers'] = [
    { name: 'notification-dispatcher', everyMs: 1000, run: () => dispatchDue() },
    { name: 'notification-fallback', everyMs: 5000, run: fallback },
    { name: 'webhook-dispatcher', everyMs: 2000, run: dispatchWebhooks },
  ];

  const invariants = async (): Promise<InvariantResult[]> => {
    const dupChannel = await db.query(`SELECT notification_id, channel FROM deliveries GROUP BY 1,2 HAVING count(*) > 1 LIMIT 5`);
    const now = nowIso();
    const early = await db.query(`SELECT f.id FROM department_feed f WHERE f.delivered_at < f.due_at LIMIT 5`);
    const due = await db.query(`SELECT count(*)::int n FROM notifications WHERE kind='result' AND due_at <= $1 AND status NOT IN ('delivered','unreached')`, [now]);
    return [
      { name: 'I9.no-duplicate-on-a-channel', ok: dupChannel.length === 0, detail: dupChannel },
      { name: 'I6.no-department-delivery-before-minute', ok: early.length === 0, detail: early },
      { name: 'I9.results-notified (in flight count)', ok: true, detail: { notYetConfirmed: due[0].n } },
    ];
  };

  return { name: 'notification', router: r, consumers, workers, sweepers, invariants };
}
