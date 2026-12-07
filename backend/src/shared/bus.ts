import type { Envelope } from './events.js';

export interface SubscribeSpec {
  /** Durable queue owned by one consumer group (e.g. `results.projector`). */
  queue: string;
  /** Routing-key patterns on the `ph.events` topic exchange. Empty = job queue. */
  patterns: string[];
  handler: (env: Envelope) => Promise<void>;
  prefetch?: number;
  maxPriority?: number;
  /** Attempts before the message is parked on `<queue>.dlq`. */
  maxAttempts?: number;
}

export interface Bus {
  /** Publish an event to the topic exchange (waits for broker confirm). */
  publish(env: Envelope): Promise<void>;
  /** Put a job directly on a work queue. */
  sendJob(queue: string, env: Envelope, opts?: { priority?: number }): Promise<void>;
  subscribe(spec: SubscribeSpec): Promise<void>;
  close(): Promise<void>;
}

/** Retry schedule shared by both bus implementations (ms per attempt). */
export const RETRY_DELAYS = [1_000, 10_000, 60_000, 600_000];
