import { Api } from '../client/api.js';
import { rng, type Rng } from '../shared/rng.js';

/**
 * What a scenario may touch: the public API (gateway), the simulators' control
 * endpoints, and a harness that can stop/start components. The same scenario
 * code runs against the in-process platform (tests) and the containers (runner).
 */
export interface Harness {
  /** Stop a component (a worker role like 'admitcard-worker', or a service like 'scoring'). */
  stop(component: string): Promise<void>;
  /** Kill a worker WHILE it is mid-job (no ack): in containers `docker kill`; in-process a crash inside the transaction. */
  kill(component: string): Promise<void>;
  /** Start a component. `budget`: in-process only, handle that many jobs then stop (lets a scenario stop a run part-way deterministically). */
  start(component: string, o?: { budget?: number }): Promise<void>;
  /** Let queued work drain (in-process: run the pump to quiescence; containers: no-op). */
  settle(): Promise<void>;
  /** Run a component's environment with a variable set (scenario 17: an old producer). */
  setEnv?(component: string, key: string, value: string | undefined): Promise<void>;
}

export interface Ctx {
  api: Api;
  sims: { payment: string; sms: string; whatsapp: string; department: string };
  harness: Harness;
  seed: number;
  rng: Rng;
  scale: number;    // number of applicants for scenarios that build an exam
  log: (msg: string, data?: unknown) => void;
  waitMs: number;   // patience for asynchronous work (bigger against containers at scale)
  burst: number;    // concurrent requests in burst scenarios (in-process: one event loop, so smaller)
}

export const PASSWORD = process.env.DEMO_PASSWORD ?? 'demo123';

export function makeCtx(base: string, sims: Ctx['sims'], harness: Harness, o: { seed?: number; scale?: number; waitMs?: number; quiet?: boolean; burst?: number } = {}): Ctx {
  const seed = o.seed ?? 42;
  return {
    api: new Api(base), sims, harness, seed, rng: rng(seed), scale: o.scale ?? 600, waitMs: o.waitMs ?? 120_000, burst: o.burst ?? 250,
    log: (m, d) => { if (!o.quiet) console.log(`  · ${m}${d === undefined ? '' : ` ${JSON.stringify(d)}`}`); },
  };
}

export async function sim(ctx: Ctx, which: keyof Ctx['sims'], path: string, body?: unknown) {
  const r = await fetch(`${ctx.sims[which]}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return r.json();
}

export function assert(cond: unknown, msg: string, detail?: unknown): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 800)}`}`);
}

/** Run `fn` over items with at most `n` in flight. */
export async function inWaves<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += n) out.push(...await Promise.all(items.slice(i, i + n).map(fn)));
  return out;
}
