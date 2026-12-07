import { Router } from 'express';
import type { Deps, ServiceModule } from '../../shared/module.js';
import { requireRole } from '../../shared/auth.js';

/**
 * Event archive: a consumer bound to every routing key ('#') that appends each
 * event once. It is the platform's history: read models rebuild from it, and
 * /trace/:id shows every event that carried a trace id, whichever service sent it.
 */
export function auditModule(d: Deps): ServiceModule {
  const { db } = d;
  const r = Router();

  r.get('/events', requireRole('admin'), async (req, res) => {
    const types = String(req.query.types ?? '').split(',').filter(Boolean);
    const after = Number(req.query.after ?? 0);
    const limit = Math.min(Number(req.query.limit ?? 1000), 5000);
    const rows = await db.query(
      `SELECT seq, id, type, version, key, producer, trace_id, occurred_at, payload FROM events
        WHERE seq > $1 ${types.length ? 'AND type = ANY($3::text[])' : ''} ORDER BY seq LIMIT $2`,
      types.length ? [after, limit, types] : [after, limit]);
    res.json(rows.map((x: any) => ({ seq: x.seq, env: { id: x.id, type: x.type, version: x.version, key: x.key, producer: x.producer, traceId: x.trace_id, occurredAt: new Date(x.occurred_at).toISOString(), payload: x.payload } })));
  });

  r.get('/trace/:id', requireRole('admin', 'helpdesk'), async (req, res) => {
    res.json(await db.query(`SELECT seq, id, type, version, key, producer, occurred_at FROM events WHERE trace_id=$1 ORDER BY seq LIMIT 2000`, [String(req.params.id)]));
  });

  r.get('/stats', requireRole('admin'), async (_req, res) => {
    res.json(await db.query(`SELECT type, version, count(*)::int n FROM events GROUP BY 1,2 ORDER BY 1,2`));
  });

  return {
    name: 'audit', router: r, workers: [], sweepers: [],
    consumers: [{
      queue: 'audit.archive', patterns: ['#'], prefetch: 200,
      handler: async (env) => {
        await db.query(
          `INSERT INTO events (id, type, version, key, producer, trace_id, occurred_at, payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
          [env.id, env.type, env.version, env.key, env.producer, env.traceId, env.occurredAt, JSON.stringify(env.payload)]);
      },
    }],
    invariants: async () => [],
  };
}
