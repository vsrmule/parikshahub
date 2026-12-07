import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * One trace id follows a request through every service: it is read from the
 * `x-trace-id` header, stored on outbox rows and job messages, and restored by
 * consumers before their handler runs.
 */
const store = new AsyncLocalStorage<{ traceId: string }>();

export function currentTraceId(): string {
  return store.getStore()?.traceId ?? 'untraced';
}

export function withTrace<T>(traceId: string | undefined, fn: () => T): T {
  return store.run({ traceId: traceId || randomUUID() }, fn);
}

export function newTraceId(): string {
  return randomUUID();
}
