import type { Db } from './db.js';
import type { Bus } from './bus.js';
import { makeEnvelope, type Envelope } from './events.js';
import type { Clock } from './clock.js';
import { log } from './log.js';

export interface Emitter {
  /** Record an event in the outbox inside the caller's transaction. */
  emit<P>(tx: Db, type: string, version: number, key: string, payload: P, id?: string): Promise<Envelope<P>>;
  /** Bulk version of emit for large fan-outs (allocation of lakhs of seats): one INSERT per call. */
  emitMany<P>(tx: Db, type: string, version: number, items: { key: string; payload: P }[]): Promise<void>;
  /** Record a job for a work queue inside the caller's transaction. */
  job<P>(tx: Db, queue: string, type: string, key: string, payload: P, opts?: { priority?: number; id?: string }): Promise<Envelope<P>>;
}

export function emitter(producer: string, clock: Clock): Emitter {
  const insert = async (tx: Db, dest: string, prio: number, env: Envelope) => {
    await tx.query(
      `INSERT INTO outbox (id, destination, priority, type, version, key, payload, trace_id, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
      [env.id, dest, prio, env.type, env.version, env.key, JSON.stringify(env.payload), env.traceId, env.occurredAt],
    );
    return env;
  };
  return {
    emit: (tx, type, version, key, payload, id) => insert(tx, 'event', 0, makeEnvelope(producer, type, version, key, payload, clock.now(), id)),
    emitMany: async (tx, type, version, items) => {
      if (!items.length) return;
      const envs = items.map((i) => makeEnvelope(producer, type, version, i.key, i.payload, clock.now()));
      await tx.query(
        `INSERT INTO outbox (id, destination, priority, type, version, key, payload, trace_id, occurred_at)
         SELECT id, 'event', 0, $2, $3, key, payload, $4, $5 FROM unnest($1::uuid[], $6::text[], $7::jsonb[]) AS t(id, key, payload)`,
        [envs.map((e) => e.id), type, version, envs[0].traceId, envs[0].occurredAt, envs.map((e) => e.key), envs.map((e) => JSON.stringify(e.payload))]);
    },
    job: (tx, queue, type, key, payload, opts) => insert(tx, queue, opts?.priority ?? 0, makeEnvelope(producer, type, 1, key, payload, clock.now(), opts?.id)),
  };
}

/**
 * Publishes unpublished outbox rows in order. Several replicas can run the
 * relay: rows are claimed with FOR UPDATE SKIP LOCKED. A crash after publish
 * but before the UPDATE republishes the row: consumers dedupe by event id.
 * Returns the number of rows published.
 */
export async function relayOnce(db: Db, bus: Bus, producer: string, batch = 500): Promise<number> {
  return db.tx(async (tx) => {
    const rows = await tx.query<any>(
      `SELECT seq, id, destination, priority, type, version, key, payload, trace_id, occurred_at
         FROM outbox WHERE published_at IS NULL ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED`, [batch]);
    if (!rows.length) return 0;
    for (const r of rows) {
      const env: Envelope = {
        id: r.id, type: r.type, version: r.version, key: r.key, payload: r.payload,
        traceId: r.trace_id, producer, occurredAt: new Date(r.occurred_at).toISOString(),
      };
      if (r.destination === 'event') await bus.publish(env);
      else await bus.sendJob(r.destination, env, { priority: r.priority });
    }
    await tx.query(`UPDATE outbox SET published_at = now() WHERE seq = ANY($1::bigint[])`, [rows.map((r) => r.seq)]);
    return rows.length;
  });
}

export function startRelay(db: Db, bus: Bus, producer: string, intervalMs = 100) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      try {
        const n = await relayOnce(db, bus, producer);
        if (n === 0) await new Promise((r) => setTimeout(r, intervalMs));
      } catch (e) {
        log.error({ err: e }, 'outbox relay failed; backing off');
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  void loop();
  return () => { stopped = true; };
}
