import type { Router } from 'express';
import type { Db } from './db.js';
import type { Bus, SubscribeSpec } from './bus.js';
import type { Clock } from './clock.js';
import type { ObjectStore } from './objectstore.js';
import type { Emitter } from './outbox.js';

export interface Deps {
  db: Db;
  bus: Bus;
  clock: Clock;
  store: ObjectStore;
  emit: Emitter;
}

export interface InvariantResult { name: string; ok: boolean; detail?: unknown }

/**
 * Every service is built the same way so the same code runs as an HTTP
 * service, as a worker process, or all in one process for tests:
 *  - router: its public HTTP API
 *  - consumers: event subscriptions (run in the service process)
 *  - workers: job-queue consumers (run in the `<service>-worker` process, scaled separately)
 *  - sweepers: periodic reconcilers (idempotent; safe on any number of replicas)
 *  - invariants: SQL checks over its own data, exposed at GET /internal/invariants
 */
export interface ServiceModule {
  name: string;
  router: Router;
  consumers: SubscribeSpec[];
  workers: SubscribeSpec[];
  sweepers: { name: string; everyMs: number; run: () => Promise<unknown> }[];
  invariants: () => Promise<InvariantResult[]>;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
