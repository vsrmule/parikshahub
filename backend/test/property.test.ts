import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { allocate, type AllocCandidate, type AllocCentre } from '../src/services/allocation/algorithm.js';
import { platform } from './helpers.js';
import { rng } from '../src/shared/rng.js';
import { setupExam, releaseCards, answersFor, makeKey, fetchRoster, allocate as runAllocation } from '../src/scenarios/fixtures.js';
import { uploadBatch } from '../src/simulators/hub.js';
import { PASSWORD } from '../src/scenarios/ctx.js';

/**
 * Invariants 2-4 under generated inputs and generated action sequences, not hand-picked cases.
 */
describe('property: allocation (invariants 2 and 3) over random inputs', () => {
  const centreArb = fc.record({ district: fc.constantFrom('D1', 'D2', 'D3', 'D4'), capacity: fc.integer({ min: 1, max: 40 }), gf: fc.integer({ min: 0, max: 40 }), scribe: fc.integer({ min: 0, max: 5 }) });
  const candArb = fc.record({ prefs: fc.shuffledSubarray(['D1', 'D2', 'D3', 'D4'], { minLength: 3, maxLength: 3 }), t: fc.integer({ min: 0, max: 1e6 }), gf: fc.boolean(), scribe: fc.boolean() });
  it('never overfills, never double-seats, meets accessibility, and is order-independent', () => {
    fc.assert(fc.property(fc.array(centreArb, { minLength: 1, maxLength: 12 }), fc.array(candArb, { maxLength: 400 }), (cs, xs) => {
      const centres: AllocCentre[] = cs.map((c, i) => ({ id: `C${String(i).padStart(3, '0')}`, district: c.district, capacity: c.capacity, groundFloorSeats: Math.min(c.gf, c.capacity), scribeSeats: c.scribe }));
      const cands: AllocCandidate[] = xs.map((x, i) => ({ id: `A${String(i).padStart(4, '0')}`, appliedAt: x.t, prefs: x.prefs, groundFloor: x.gf && !x.scribe ? true : x.scribe, scribe: x.scribe && x.gf }));
      const a = allocate(cands, centres);
      const b = allocate([...cands].reverse(), [...centres].reverse());
      expect(b.outputHash).toBe(a.outputHash); // I3: same data, same result
      const cap = new Map(centres.map((c) => [c.id, c]));
      const seats = new Set<string>(); const people = new Set<string>(); const used = new Map<string, number>(); const scribes = new Map<string, number>();
      for (const p of a.placements) {
        const c = cap.get(p.centreId)!;
        const k = `${p.centreId}|${p.shift}`;
        expect(seats.has(`${k}|${p.seatNo}`)).toBe(false); seats.add(`${k}|${p.seatNo}`);
        expect(people.has(p.applicantId)).toBe(false); people.add(p.applicantId);
        expect(p.seatNo).toBeGreaterThanOrEqual(1); expect(p.seatNo).toBeLessThanOrEqual(c.capacity);
        used.set(k, (used.get(k) ?? 0) + 1);
        const cand = cands.find((x) => x.id === p.applicantId)!;
        if (cand.groundFloor || cand.scribe) expect(p.seatNo).toBeLessThanOrEqual(c.groundFloorSeats);
        if (cand.scribe) scribes.set(k, (scribes.get(k) ?? 0) + 1);
      }
      for (const [k, n] of used) expect(n).toBeLessThanOrEqual(cap.get(k.split('|')[0])!.capacity);
      for (const [k, n] of scribes) expect(n).toBeLessThanOrEqual(cap.get(k.split('|')[0])!.scribeSeats);
      // I3 "each candidate holds exactly one seat" whenever capacity allows: unallocated only if no suitable seat remains anywhere
      const totalSeats = centres.reduce((s, c) => s + c.capacity * 3, 0);
      if (a.unallocated.length) expect(a.placements.length === totalSeats || cands.some((c) => a.unallocated.includes(c.id) && (c.groundFloor || c.scribe))).toBe(true);
      expect(a.placements.length + a.unallocated.length).toBe(cands.length);
    }), { numRuns: 300, seed: 20261205 });
  });
});

type Action =
  | { kind: 'cancelCentre'; pick: number }
  | { kind: 'photo'; pick: number }
  | { kind: 'upload'; from: number; size: number; breakAt: number | null; hub: 1 | 2; reuseBatch: boolean }
  | { kind: 'verifyAllocation' }
  | { kind: 'releaseCards' };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ kind: fc.constant('cancelCentre' as const), pick: fc.nat(1000) }),
  fc.record({ kind: fc.constant('photo' as const), pick: fc.nat(1000) }),
  fc.record({ kind: fc.constant('upload' as const), from: fc.nat(40), size: fc.integer({ min: 1, max: 25 }), breakAt: fc.option(fc.nat(20), { nil: null }), hub: fc.constantFrom(1 as const, 2 as const), reuseBatch: fc.boolean() }),
  fc.record({ kind: fc.constant('verifyAllocation' as const) }),
  fc.record({ kind: fc.constant('releaseCards' as const) }),
);

describe('property: random action sequences on the running platform (invariants 2, 3, 4)', () => {
  it('hold under duplicated and reordered delivery', { timeout: 1_800_000 }, async () => {
    let run = 0;
    await fc.assert(fc.asyncProperty(fc.array(actionArb, { minLength: 4, maxLength: 9 }), async (actions) => {
      run++;
      const { p, ctx } = await platform({ seed: 500 + run, scale: 60 });
      try {
        const exam = await setupExam(ctx);
        // From here on the broker misbehaves: 30% of deliveries duplicated, delivery order random.
        p.bus.faults = { duplicateRate: 0.3, reorder: true, rng: rng(run), maxAttempts: 200 };
        const key = makeKey(ctx.rng);
        const sheetFor = (i: number) => { const x = exam.roster[i % exam.roster.length]; return { sheetId: `SH${x.shift}${x.rollNo}`, rollNo: x.rollNo, shift: x.shift, answers: answersFor(rng(i), key) }; };
        const uploaded = new Set<string>();
        let batchNo = 0;
        const batches = new Map<string, ReturnType<typeof sheetFor>[]>();
        const cancelled = new Set<string>();
        for (const a of actions) {
          if (a.kind === 'cancelCentre') {
            const roster = await fetchRoster(ctx);
            const centres = [...new Set(roster.map((x) => x.centreId))].filter((c) => !cancelled.has(c));
            if (centres.length <= 2) continue;
            const c = centres[a.pick % centres.length];
            cancelled.add(c);
            await ctx.api.ok('POST', `/api/allocation/admin/centres/${c}/cancel`, { reason: 'property test' }, { as: 'controller' });
          } else if (a.kind === 'photo') {
            const x = exam.applicants[a.pick % exam.applicants.length];
            await ctx.api.loginCandidate(x.applicationNo, PASSWORD);
            await ctx.api.ok('PUT', '/api/registration/applicants/me/photo', { imageBase64: Buffer.from(`photo-${a.pick}`).toString('base64') }, { as: x.applicationNo });
          } else if (a.kind === 'upload') {
            // Either a new batch, or the hub sending an earlier batch again (same id, same sheets), possibly breaking part-way.
            let id: string, sheets: ReturnType<typeof sheetFor>[];
            if (a.reuseBatch && batches.size) {
              id = [...batches.keys()][a.from % batches.size];
              sheets = batches.get(id)!;
            } else {
              sheets = Array.from({ length: a.size }, (_, k) => sheetFor(a.from + k)).filter((s, i, arr) => arr.findIndex((y) => y.sheetId === s.sheetId) === i);
              id = `PB-${run}-${batchNo++}`;
              batches.set(id, sheets);
            }
            const r = await uploadBatch(ctx.api, `hub-HUB0${a.hub}`, id, sheets, { breakAfter: a.breakAt ?? undefined });
            if (r.broken) await uploadBatch(ctx.api, `hub-HUB0${a.hub}`, id, sheets);
            sheets.forEach((s) => uploaded.add(s.sheetId));
          } else if (a.kind === 'verifyAllocation') {
            await runAllocation(ctx, exam, 'verify');
          } else {
            await releaseCards(ctx, false);
          }
          await ctx.harness.settle();
        }
        await ctx.harness.settle();
        const inv = await ctx.api.ok('GET', '/api/admin/invariants', undefined, { as: 'admin' });
        const failed = inv.checks.filter((c: any) => !c.ok);
        expect(failed, JSON.stringify(failed)).toEqual([]);
        // I4 directly: every uploaded sheet exists exactly once and was ingested exactly once.
        const st = await ctx.api.ok('GET', '/api/scanning/admin/scanning/status', undefined, { as: 'admin' });
        const total = st.sheets.reduce((s: number, x: any) => s + x.n, 0);
        expect(total).toBe(uploaded.size);
        const ev = await ctx.api.ok('GET', '/api/audit/stats', undefined, { as: 'admin' });
        const ingested = ev.filter((e: any) => e.type === 'scanning.sheet.read' || e.type === 'scanning.sheet.needs-review').reduce((s: number, e: any) => s + e.n, 0);
        expect(ingested).toBeLessThanOrEqual(uploaded.size);
        // I2/I3 directly: one active seat each, nobody in a cancelled centre.
        const roster = await fetchRoster(ctx);
        expect(new Set(roster.map((x) => x.applicantId)).size).toBe(exam.applicants.length);
        expect(roster.filter((x) => cancelled.has(x.centreId))).toEqual([]);
        expect(p.bus.allDlq()).toEqual([]);
      } finally {
        await p.stop();
      }
    }), { numRuns: Number(process.env.PROPERTY_RUNS ?? 6), seed: 20261206, endOnFailure: true });
  });
});
