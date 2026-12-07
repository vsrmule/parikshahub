import type { Bus, SubscribeSpec } from './bus.js';
import type { Envelope } from './events.js';
import { topicMatches } from './topic.js';
import { withTrace } from './trace.js';
import type { Rng } from './rng.js';

interface Msg { env: Envelope; attempt: number; priority: number; seq: number }
interface Q { spec?: SubscribeSpec; msgs: Msg[]; dlq: Msg[]; paused: boolean; budget?: number }

/**
 * In-memory broker with the same at-least-once semantics as RabbitMQ, plus
 * fault injection: duplicate delivery, random reordering, paused consumers
 * (a stopped worker). Used by the automated tests and the property tests.
 */
export class MemoryBus implements Bus {
  queues = new Map<string, Q>();
  history: Envelope[] = [];
  private seq = 0;
  faults = { duplicateRate: 0, reorder: false, rng: undefined as Rng | undefined, maxAttempts: undefined as number | undefined };

  private q(name: string): Q {
    let q = this.queues.get(name);
    if (!q) this.queues.set(name, (q = { msgs: [], dlq: [], paused: false }));
    return q;
  }

  private push(q: Q, env: Envelope, priority: number, attempt = 0) {
    q.msgs.push({ env, attempt, priority, seq: this.seq++ });
    const r = this.faults.rng;
    if (r && this.faults.duplicateRate > 0 && r.chance(this.faults.duplicateRate)) {
      q.msgs.push({ env, attempt, priority, seq: this.seq++ });
    }
  }

  async publish(env: Envelope) {
    this.history.push(env);
    for (const q of this.queues.values()) {
      if (q.spec && q.spec.patterns.some((p) => topicMatches(p, env.type))) this.push(q, env, 0);
    }
  }

  async sendJob(queue: string, env: Envelope, opts?: { priority?: number }) {
    this.push(this.q(queue), env, opts?.priority ?? 0);
  }

  async subscribe(spec: SubscribeSpec) {
    this.q(spec.queue).spec = spec;
  }

  pause(queue: string, paused = true) { const q = this.q(queue); q.paused = paused; if (!paused) q.budget = undefined; }
  /** Let a paused queue handle exactly `n` more deliveries, then pause it again (a worker that stops part-way). */
  allow(queue: string, n: number) { const q = this.q(queue); q.paused = false; q.budget = n; }
  dlq(queue: string) { return this.q(queue).dlq.map((m) => m.env); }
  allDlq() { return [...this.queues.entries()].flatMap(([name, q]) => q.dlq.map((m) => ({ queue: name, type: m.env.type }))); }
  depth(queue: string) { return this.q(queue).msgs.length; }

  private take(): [Q, Msg] | undefined {
    const ready = [...this.queues.values()].filter((q) => q.spec && !q.paused && q.msgs.length);
    if (!ready.length) return undefined;
    const r = this.faults.rng;
    const q = this.faults.reorder && r ? r.pick(ready) : ready[0];
    let idx: number;
    if (this.faults.reorder && r) idx = r.int(0, q.msgs.length - 1);
    else {
      // highest priority first, then FIFO — same as a RabbitMQ priority queue
      idx = 0;
      for (let i = 1; i < q.msgs.length; i++) {
        const a = q.msgs[i], b = q.msgs[idx];
        if (a.priority > b.priority || (a.priority === b.priority && a.seq < b.seq)) idx = i;
      }
    }
    if (q.budget !== undefined && --q.budget <= 0) { q.paused = true; q.budget = undefined; }
    return [q, q.msgs.splice(idx, 1)[0]];
  }

  /** Deliver until every unpaused queue is empty. Returns messages handled. */
  async drain(maxDeliveries = 10_000_000): Promise<number> {
    let n = 0;
    for (let next = this.take(); next && n < maxDeliveries; next = this.take(), n++) {
      const [q, m] = next;
      try {
        await withTrace(m.env.traceId, () => q.spec!.handler(m.env));
      } catch (e) {
        const attempt = m.attempt + 1;
        if (attempt >= (this.faults.maxAttempts ?? q.spec!.maxAttempts ?? 5)) q.dlq.push({ ...m, attempt });
        else q.msgs.push({ ...m, attempt, seq: this.seq++ });
      }
    }
    return n;
  }

  async close() {}
}
