import type { Redis } from 'ioredis';

/**
 * Time is injected everywhere. Services never call Date.now() directly for
 * business decisions (publication minute, deadlines, retries), so tests and the
 * scenario runner can move time without waiting.
 */
export interface Clock {
  now(): Date;
}

export class FakeClock implements Clock {
  constructor(private t = new Date('2026-12-01T00:00:00Z').getTime()) {}
  now() { return new Date(this.t); }
  set(d: Date | string) { this.t = new Date(d).getTime(); }
  advance(ms: number) { this.t += ms; }
}

export const systemClock: Clock = { now: () => new Date() };

/**
 * Shared, controllable clock for the running platform. An offset (ms) is kept
 * in Redis under `ph:clock:offset`; every process polls it, so moving time is
 * one write that all services observe within ~250 ms. Only honoured when
 * ALLOW_CLOCK_CONTROL=true (never in a real deployment).
 */
export class RedisClock implements Clock {
  private offset = 0;
  private timer?: NodeJS.Timeout;
  constructor(private redis: Redis) {}
  async start() {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh().catch(() => {}), 250);
    this.timer.unref();
  }
  private async refresh() {
    const v = await this.redis.get('ph:clock:offset');
    this.offset = v ? parseInt(v, 10) : 0;
  }
  now() { return new Date(Date.now() + this.offset); }
  stop() { if (this.timer) clearInterval(this.timer); }
}

/** In-process controllable clock (tests and the all-in-one demo): real time plus an offset. */
export class OffsetClock implements Clock {
  offsetMs = 0;
  now() { return new Date(Date.now() + this.offsetMs); }
}
