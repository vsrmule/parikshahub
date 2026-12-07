import type { Server } from 'node:http';
import type { Deps, ServiceModule } from './shared/module.js';
import { createApp, finishApp } from './shared/http.js';
import { requireRole } from './shared/auth.js';
import { startRelay } from './shared/outbox.js';
import { log } from './shared/log.js';
import { withTrace, newTraceId } from './shared/trace.js';

export interface RunOptions {
  port?: number;            // HTTP API (omit for a pure worker; a worker still gets /healthz)
  consumers?: boolean;      // event subscriptions
  workerQueues?: string[];  // job queues this process consumes ([] = none)
  sweepers?: boolean;       // periodic reconcilers
  relay?: boolean;          // outbox relay
}

/** HTTP app for a module: its router + /internal endpoints every service has. */
export function appFor(m: ServiceModule, deps: Deps) {
  const app = createApp(m.name);
  app.use(m.router);
  app.get('/internal/invariants', requireRole('admin'), async (_req, res) => {
    res.json({ service: m.name, checks: await m.invariants() });
  });
  // Trace support: every outbox row (event or job) this service produced for a trace id.
  app.get('/internal/outbox', requireRole('admin', 'helpdesk'), async (req, res) => {
    res.json(await deps.db.query(
      `SELECT seq, id, destination, type, version, key, occurred_at, published_at FROM outbox WHERE trace_id=$1 ORDER BY seq LIMIT 500`, [String(req.query.traceId)]));
  });
  app.get('/internal/outbox/lag', requireRole('admin'), async (_req, res) => {
    const [x] = await deps.db.query(`SELECT count(*)::int AS unpublished, min(occurred_at) AS oldest FROM outbox WHERE published_at IS NULL`);
    res.json(x);
  });
  return finishApp(app);
}

/**
 * CRASH_AFTER_JOBS=N makes a worker die (process.exit, no ack, mid-transaction)
 * while handling job N+1: a real crash for scenarios 4 and 11.
 */
function crashInjector() {
  const limit = process.env.CRASH_AFTER_JOBS ? parseInt(process.env.CRASH_AFTER_JOBS, 10) : undefined;
  let handled = 0;
  return () => {
    if (limit !== undefined && ++handled > limit) {
      log.fatal({ handled }, 'CRASH_AFTER_JOBS reached: exiting mid-job');
      process.exit(137);
    }
  };
}

export async function run(m: ServiceModule, deps: Deps, o: RunOptions): Promise<{ server?: Server; stop: () => void }> {
  const stops: (() => void)[] = [];
  if (o.relay !== false) stops.push(startRelay(deps.db, deps.bus, m.name));
  if (o.consumers) for (const c of m.consumers) await deps.bus.subscribe(c);
  const crash = crashInjector();
  for (const w of m.workers.filter((w) => o.workerQueues?.includes(w.queue))) {
    await deps.bus.subscribe({ ...w, handler: async (env) => { crash(); await w.handler(env); } });
    log.info({ queue: w.queue }, 'worker consuming');
  }
  if (o.sweepers) {
    for (const s of m.sweepers) {
      let busy = false;
      const t = setInterval(() => {
        if (busy) return;
        busy = true;
        withTrace(newTraceId(), () => s.run())
          .catch((e) => log.error({ err: e, sweeper: s.name }, 'sweeper failed'))
          .finally(() => { busy = false; });
      }, s.everyMs);
      stops.push(() => clearInterval(t));
    }
  }
  let server: Server | undefined;
  if (o.port !== undefined) {
    const app = appFor(m, deps);
    server = await new Promise<Server>((res) => { const s = app.listen(o.port, () => res(s)); });
  }
  return { server, stop: () => { stops.forEach((f) => f()); server?.close(); } };
}
