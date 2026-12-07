import http from 'node:http';
import { Redis } from 'ioredis';
import { env, envInt } from './shared/config.js';
import { connectPg } from './shared/db.js';
import { RabbitBus } from './shared/bus-rabbit.js';
import { RedisClock } from './shared/clock.js';
import { S3ObjectStore } from './shared/objectstore.js';
import { emitter } from './shared/outbox.js';
import { EV } from './shared/events.js';
import { signToken } from './shared/auth.js';
import { log } from './shared/log.js';
import { run } from './runtime.js';
import { buildModule, ROLES, DEFAULT_TUNING, type Endpoints } from './wiring.js';
import { gatewayApp, SERVICES } from './gateway/server.js';
import { paymentSimulator } from './simulators/payment.js';
import { messagingSimulator } from './simulators/messaging.js';
import { departmentSimulator } from './simulators/department.js';
import { hubSimulator } from './simulators/hub.js';
import type { HistorySource } from './services/results/service.js';

/**
 * One image, many processes: ROLE picks what this container is.
 * docker-compose.yml runs one container per role; any worker role can be scaled
 * (`docker compose up --scale admitcard-worker=4`).
 */
const role = env('ROLE');
const port = envInt('PORT', 3000);
const serviceUrl = (s: string) => process.env[`${s.toUpperCase()}_URL`] ?? `http://${s}:3000`;

const endpoints: Endpoints = {
  publicUrl: () => env('PUBLIC_URL', 'http://localhost:8080'),
  paymentSim: () => env('PAYMENT_URL', 'http://sim-payment:3000'),
  smsSim: () => env('SMS_URL', 'http://sim-sms:3000'),
  whatsappSim: () => env('WHATSAPP_URL', 'http://sim-whatsapp:3000'),
  paymentCallback: () => env('PAYMENT_CALLBACK_URL', 'http://gateway:3000/api/registration/payments/callback'),
  gatewaySecret: env('GATEWAY_SECRET', 'sim-gateway-secret'),
};

async function main() {
  const redis = new Redis(env('REDIS_URL', 'redis://redis:6379'), { maxRetriesPerRequest: 2, lazyConnect: false });
  redis.on('error', (e) => log.warn({ err: e.message }, 'redis error'));
  const clock = new RedisClock(redis);
  if (process.env.ALLOW_CLOCK_CONTROL === 'true') await clock.start();

  if (role === 'gateway') {
    const services = Object.fromEntries(SERVICES.map((s) => [s, serviceUrl(s)]));
    const app = gatewayApp({
      services, clock, webDir: process.env.WEB_DIR,
      setClockOffset: process.env.ALLOW_CLOCK_CONTROL === 'true' ? async (ms) => { await redis.set('ph:clock:offset', String(Math.round(ms))); } : undefined,
      currentOffset: async () => parseInt((await redis.get('ph:clock:offset')) ?? '0', 10),
    });
    http.createServer(app).listen(port, () => log.info({ port }, 'gateway up'));
    return;
  }

  if (role.startsWith('sim-')) {
    const receipts = (ch: string) => `${serviceUrl('notification')}/vendors/${ch}/receipts`;
    const app =
      role === 'sim-payment' ? paymentSimulator({ secret: endpoints.gatewaySecret }).app
      : role === 'sim-sms' ? messagingSimulator('sms', { receiptUrl: receipts('sms'), seed: envInt('SEED', 42) }).app
      : role === 'sim-whatsapp' ? messagingSimulator('whatsapp', { receiptUrl: receipts('whatsapp'), seed: envInt('SEED', 42) }).app
      : role === 'sim-department' ? departmentSimulator((dept) => `dept-secret-${dept}-0123456789`).app
      : role === 'sim-hub' ? hubSimulator(env('GATEWAY_URL', 'http://gateway:3000'), async () => {
        const r = await fetch(`${env('GATEWAY_URL', 'http://gateway:3000')}/api/auth/staff`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'hub-HUB01', password: env('DEMO_PASSWORD', 'demo123') }) });
        return (await r.json()).token;
      }).app
      : undefined;
    if (!app) throw new Error(`unknown simulator ${role}`);
    app.listen(port, () => log.info({ port, role }, 'simulator up'));
    return;
  }

  const spec = ROLES[role];
  if (!spec) throw new Error(`unknown ROLE ${role}`);
  const db = await connectPg(env('DATABASE_URL_TEMPLATE', 'postgres://ph:ph@postgres:5432/{db}').replace('{db}', spec.service), spec.service, envInt('DB_POOL', 10));
  const bus = await RabbitBus.connect(env('AMQP_URL', 'amqp://ph:ph@rabbitmq:5672'));
  const store = new S3ObjectStore(env('S3_ENDPOINT', 'http://minio:9000'), env('S3_BUCKET', 'parikshahub'), env('S3_KEY', 'minio'), env('S3_SECRET', 'minio-secret'));
  await store.init();
  const emit = emitter(spec.service, clock);
  const deps = { db, bus, clock, store, emit };
  bus.onDeadLetter = async (queue, e, err) => {
    await db.tx((tx) => emit.emit(tx, EV.OpsAlert, 1, queue, { code: 'queue.dead-letter', severity: 'critical', source: role, ref: e.id,
      message: `Message ${e.type} (${e.id}) parked on ${queue}.dlq after repeated failures: ${String((err as Error)?.message ?? err)}` }));
  };
  const history: HistorySource = async (types, after, limit) => {
    const r = await fetch(`${serviceUrl('audit')}/events?types=${types.join(',')}&after=${after}&limit=${limit}`, { headers: { authorization: `Bearer ${signToken({ sub: 'system', role: 'admin' }, '5m')}` } });
    return r.json();
  };
  const tuning = {
    smsReceiptTimeoutMs: envInt('SMS_RECEIPT_TIMEOUT_MS', DEFAULT_TUNING.smsReceiptTimeoutMs),
    whatsappReceiptTimeoutMs: envInt('WHATSAPP_RECEIPT_TIMEOUT_MS', DEFAULT_TUNING.whatsappReceiptTimeoutMs),
    smsPerSecond: envInt('SMS_PER_SECOND', DEFAULT_TUNING.smsPerSecond),
  };
  const m = buildModule(spec.service, deps, endpoints, { redis, history, tuning });

  if (spec.kind === 'service') {
    await run(m, deps, { port, consumers: true, sweepers: true, workerQueues: [] });
    log.info({ role, port }, 'service up');
  } else {
    const queues = process.env.WORKER_QUEUES ? process.env.WORKER_QUEUES.split(',') : spec.queues!;
    await run(m, deps, { consumers: false, sweepers: false, workerQueues: queues });
    http.createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, role })); }).listen(port);
    log.info({ role, queues }, 'worker up');
  }
  const shutdown = () => { log.info('shutting down'); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { log.fatal({ err: e }, 'failed to start'); process.exit(1); });
