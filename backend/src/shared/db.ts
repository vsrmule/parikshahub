import pg from 'pg';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';

/**
 * Thin query interface used by every service. Drizzle owns the schema and the
 * migrations (see src/services/<svc>/schema.ts and migrations/<svc>); runtime
 * queries are parameterised SQL because the hot paths are set-based
 * (INSERT ... SELECT unnest, FOR UPDATE SKIP LOCKED, ON CONFLICT DO NOTHING)
 * and must stay readable for review.
 *
 * Two implementations: node-postgres (the running platform) and PGlite (real
 * Postgres compiled to WASM, used by the automated tests so they need no
 * container).
 */
export interface Db {
  query<T = any>(text: string, params?: unknown[]): Promise<T[]>;
  tx<R>(fn: (t: Db) => Promise<R>): Promise<R>;
  close(): Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
// src/shared -> ../../migrations (tsx) ; dist/src/shared -> ../../../migrations (compiled)
export const migrationsDir = (service: string) => path.resolve(process.env.MIGRATIONS_DIR ?? path.resolve(here, here.includes(`${path.sep}dist${path.sep}`) ? '../../../migrations' : '../../migrations'), service);

class PgClientDb implements Db {
  constructor(private client: pg.PoolClient) {}
  async query<T>(text: string, params?: unknown[]) {
    return (await this.client.query(text, params as any[])).rows as T[];
  }
  tx<R>(fn: (t: Db) => Promise<R>): Promise<R> { return fn(this); }
  async close() {}
}

export class PgDb implements Db {
  constructor(public pool: pg.Pool) {}
  async query<T>(text: string, params?: unknown[]) {
    return (await this.pool.query(text, params as any[])).rows as T[];
  }
  async tx<R>(fn: (t: Db) => Promise<R>): Promise<R> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await fn(new PgClientDb(client));
      await client.query('COMMIT');
      return r;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
  async close() { await this.pool.end(); }
}

export async function connectPg(url: string, service: string, poolSize = 10): Promise<PgDb> {
  const pool = new pg.Pool({ connectionString: url, max: poolSize });
  // numeric -> string by default; bigint (int8) we parse as number (counts / seq fit in 2^53)
  pg.types.setTypeParser(20, (v) => parseInt(v, 10));
  // A service and its workers start together: serialise migrations with a session advisory lock.
  const lockClient = await pool.connect();
  try {
    await lockClient.query('SELECT pg_advisory_lock(727272)');
    await migratePg(drizzlePg(pool), { migrationsFolder: migrationsDir(service) });
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock(727272)').catch(() => {});
    lockClient.release();
  }
  return new PgDb(pool);
}

/** PGlite-backed Db for tests. One isolated database per service, as in production. */
export async function connectPglite(service: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  const client = new PGlite({ parsers: { 20: (v: string) => parseInt(v, 10) } } as any);
  await migrate(drizzle(client), { migrationsFolder: migrationsDir(service) });
  const wrap = (q: { query: (t: string, p?: any[]) => Promise<{ rows: any[] }> }, inTx: boolean): Db => ({
    query: async (t, p) => (await q.query(t, p as any[])).rows,
    tx: (fn) => (inTx ? fn(wrap(q, true)) : client.transaction((tx) => fn(wrap(tx as any, true)))),
    close: async () => { if (!inTx) await client.close(); },
  });
  return wrap(client as any, false);
}
