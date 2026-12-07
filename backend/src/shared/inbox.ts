import type { Db } from './db.js';
import type { Envelope } from './events.js';

/**
 * Run `fn` at most once per (consumer, event id). The inbox row and the
 * handler's writes commit together, so a redelivered message (duplicate,
 * retry after crash) is a no-op. Returns false if it was already processed.
 */
export async function once(db: Db, consumer: string, env: Envelope, fn: (tx: Db) => Promise<void>): Promise<boolean> {
  return db.tx(async (tx) => {
    const r = await tx.query(`INSERT INTO inbox (consumer, event_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING event_id`, [consumer, env.id]);
    if (!r.length) return false;
    await fn(tx);
    return true;
  });
}
