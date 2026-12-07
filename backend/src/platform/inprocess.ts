import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type express from 'express';
import { connectPglite, type Db } from '../shared/db.js';
import { MemoryBus } from '../shared/bus-memory.js';
import { OffsetClock } from '../shared/clock.js';
import { MemoryObjectStore } from '../shared/objectstore.js';
import { emitter, relayOnce } from '../shared/outbox.js';
import type { Deps, ServiceModule } from '../shared/module.js';
import { appFor } from '../runtime.js';
import { buildModule, DEFAULT_TUNING, type Tuning } from '../wiring.js';
import { gatewayApp, SERVICES } from '../gateway/server.js';
import { paymentSimulator } from '../simulators/payment.js';
import { messagingSimulator } from '../simulators/messaging.js';
import { departmentSimulator } from '../simulators/department.js';
import type { HistorySource } from '../services/results/service.js';
import { log } from '../shared/log.js';
import { withTrace, newTraceId } from '../shared/trace.js';

/**
 * The whole platform in one Node process: every service with its OWN database
 * (one PGlite instance each), a broker with RabbitMQ's delivery semantics
 * (MemoryBus), an object store, the simulators and the gateway, all over real
 * HTTP on local ports. Used by the automated tests (so they run anywhere, no
 * containers) and by `npm run dev:all`. Faults are injected through the same
 * HTTP control endpoints as in the containerised platform, plus queue pausing
 * to stand in for a stopped worker.
 */
export interface InProcess {
  url: string;
  clock: OffsetClock;
  bus: MemoryBus;
  store: MemoryObjectStore;
  dbs: Record<string, Db>;
  modules: Record<string, ServiceModule>;
  sims: { payment: ReturnType<typeof paymentSimulator>; sms: ReturnType<typeof messagingSimulator>; whatsapp: ReturnType<typeof messagingSimulator>; department: ReturnType<typeof departmentSimulator>; urls: Record<string, string> };
  /** Relay every outbox and deliver every message until nothing moves. */
  settle(): Promise<void>;
  stopService(name: string): void;
  startService(name: string): void;
  stop(): Promise<void>;
}

async function reserve(state: { closing: boolean }, port = 0, host = '127.0.0.1'): Promise<{ server: http.Server; url: string; attach: (app: express.Express | http.RequestListener) => void }> {
  let handler: http.RequestListener = (_q, s) => { s.statusCode = 503; s.end(); };
  const server = http.createServer((q, s) => (state.closing ? (s.statusCode = 503, s.end()) : handler(q, s)));
  await new Promise<void>((r) => server.listen(port, host, 4096, () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, url, attach: (app) => { handler = app as http.RequestListener; } };
}

export async function startInProcess(o: { tuning?: Partial<Tuning>; sweepEveryMs?: number; seed?: number; port?: number; webDir?: string } = {}): Promise<InProcess> {
  const clock = new OffsetClock();
  const bus = new MemoryBus();
  const store = new MemoryObjectStore();
  const gatewaySecret = 'sim-gateway-secret';
  const tuning: Tuning = { ...DEFAULT_TUNING, ...(o.tuning ?? {}) };

  const state = { closing: false };
  const slots: Record<string, Awaited<ReturnType<typeof reserve>>> = {};
  for (const n of [...SERVICES, 'gateway', 'payment', 'sms', 'whatsapp', 'department']) slots[n] = await reserve(state, n === 'gateway' ? o.port ?? 0 : 0, n === 'gateway' && o.port ? '0.0.0.0' : '127.0.0.1');
  const gw = () => slots.gateway.url;

  const sims = {
    payment: paymentSimulator({ secret: gatewaySecret }),
    sms: messagingSimulator('sms', { receiptUrl: `${gw()}/api/notification/vendors/sms/receipts`, seed: o.seed ?? 42 }),
    whatsapp: messagingSimulator('whatsapp', { receiptUrl: `${gw()}/api/notification/vendors/whatsapp/receipts`, seed: o.seed ?? 42 }),
    department: departmentSimulator((dept) => `dept-secret-${dept}-0123456789`),
    urls: {} as Record<string, string>,
  };
  for (const n of ['payment', 'sms', 'whatsapp', 'department'] as const) { slots[n].attach(sims[n].app); sims.urls[n] = slots[n].url; }

  const dbs: Record<string, Db> = {};
  const modules: Record<string, ServiceModule> = {};
  const deps: Record<string, Deps> = {};
  const stopped = new Set<string>();
  const history: HistorySource = async (types, after, limit) => {
    const rows = await dbs.audit.query(`SELECT seq, id, type, version, key, producer, trace_id, occurred_at, payload FROM events WHERE seq > $1 AND type = ANY($2::text[]) ORDER BY seq LIMIT $3`, [after, types, limit]);
    return rows.map((x: any) => ({ seq: x.seq, env: { id: x.id, type: x.type, version: x.version, key: x.key, producer: x.producer, traceId: x.trace_id, occurredAt: new Date(x.occurred_at).toISOString(), payload: x.payload } }));
  };
  for (const name of SERVICES) {
    dbs[name] = await connectPglite(name);
    deps[name] = { db: dbs[name], bus, clock, store, emit: emitter(name, clock) };
    modules[name] = buildModule(name, deps[name], {
      publicUrl: gw, paymentSim: () => sims.urls.payment, smsSim: () => sims.urls.sms, whatsappSim: () => sims.urls.whatsapp,
      paymentCallback: () => `${gw()}/api/registration/payments/callback`, gatewaySecret,
    }, { history, tuning });
    const app = appFor(modules[name], deps[name]);
    slots[name].attach((q: http.IncomingMessage, s: http.ServerResponse) => (stopped.has(name) ? (s.statusCode = 503, s.end(JSON.stringify({ error: `${name} stopped` }))) : (app as any)(q, s)));
    for (const c of [...modules[name].consumers, ...modules[name].workers]) await bus.subscribe(c);
  }
  slots.gateway.attach(gatewayApp({
    services: Object.fromEntries(SERVICES.map((s) => [s, slots[s].url])), clock,
    setClockOffset: async (ms) => { clock.offsetMs = ms; }, currentOffset: async () => clock.offsetMs, webDir: o.webDir,
  }));

  // ---- pump: relay outboxes, deliver messages, run sweepers on their schedules
  let running = true;
  let pumping: Promise<void> = Promise.resolve();
  const last: Record<string, number> = {};
  const sweepScale = o.sweepEveryMs;
  async function relayAll() {
    let moved = 0;
    for (const n of SERVICES) {
      if (stopped.has(n)) continue;
      for (let k = relayOnce(dbs[n], bus, n); (await k) > 0; k = relayOnce(dbs[n], bus, n)) moved++;
    }
    return moved;
  }
  async function sweep(force: boolean) {
    for (const n of SERVICES) {
      if (stopped.has(n)) continue;
      for (const s of modules[n].sweepers) {
        const key = `${n}.${s.name}`;
        const every = sweepScale ?? Math.max(50, s.everyMs / 20);
        if (!force && Date.now() - (last[key] ?? 0) < every) continue;
        last[key] = Date.now();
        try { await withTrace(newTraceId(), () => s.run()); } catch (e) { log.warn({ err: (e as Error).message, sweeper: key }, 'sweeper failed'); }
      }
    }
  }
  async function step(force = false) {
    const a = await relayAll();
    const b = await bus.drain(5000);
    await sweep(force);
    return a + b;
  }
  const loop = async () => {
    while (running) {
      pumping = step().then(() => {});
      await pumping.catch((e) => log.error({ err: e }, 'pump failed'));
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  void loop();

  return {
    url: gw(), clock, bus, store, dbs, modules, sims,
    async settle() {
      await pumping.catch(() => {});
      for (let i = 0; i < 200; i++) {
        const before = bus.history.length;
        const moved = await step(true);
        if (moved === 0 && bus.history.length === before) return;
      }
    },
    stopService(name) { stopped.add(name); for (const c of [...modules[name].consumers, ...modules[name].workers]) bus.pause(c.queue, true); },
    startService(name) { stopped.delete(name); for (const c of [...modules[name].consumers, ...modules[name].workers]) bus.pause(c.queue, false); },
    async stop() {
      running = false;
      state.closing = true;
      await pumping.catch(() => {});
      for (const s of Object.values(slots)) s.server.close();
      for (const d of Object.values(dbs)) await d.close();
    },
  };
}
