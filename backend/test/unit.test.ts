import { describe, it, expect } from 'vitest';
import { scoreSheet, stats, combine, normalise, round2, meritOrder, selectCandidates, explainChange, type AnswerKey } from '../src/services/scoring/engine.js';
import { allocate, type AllocCandidate, type AllocCentre } from '../src/services/allocation/algorithm.js';
import { encodeSheet, decodeSheet, makeSheet, readOmr, CorruptSheetError } from '../src/shared/sheet-format.js';
import { upcast, EV, makeEnvelope } from '../src/shared/events.js';
import { topicMatches } from '../src/shared/topic.js';
import { signWebhook } from '../src/services/notification/service.js';
import { hmacVerify } from '../src/shared/hash.js';
import { rng } from '../src/shared/rng.js';
import { makeApplicants, makeExamPlan } from '../src/scenarios/fixtures.js';

const key = (answers: string, extra: { dropped?: number[]; multi?: Record<number, string[]> } = {}): AnswerKey =>
  Array.from({ length: 150 }, (_, i) => ({ q: i + 1, accept: extra.multi?.[i + 1] ?? [answers[i]], dropped: extra.dropped?.includes(i + 1) ?? false }));

describe('scoring rules (brief: +1 / −0.25 / 0, dropped +1 for all, multiple correct accepted)', () => {
  const k = 'A'.repeat(150);
  it('scores correct, wrong, blank and multi-marked', () => {
    const ans = 'A'.repeat(100) + 'B'.repeat(20) + '-'.repeat(20) + '*'.repeat(10);
    const s = scoreSheet(ans, key(k));
    expect(s).toMatchObject({ correct: 100, wrong: 30, blank: 20, dropped: 0 });
    expect(s.quarters / 4).toBe(100 - 30 * 0.25);
  });
  it('a dropped question gives everyone +1, including blanks and wrong answers', () => {
    const ans = '-' + 'B' + 'A'.repeat(148);
    const s = scoreSheet(ans, key(k, { dropped: [1, 2] }));
    expect(s).toMatchObject({ correct: 148, dropped: 2, wrong: 0, blank: 0 });
    expect(s.quarters / 4).toBe(150);
  });
  it('a question with two correct answers accepts either', () => {
    const s = scoreSheet('C' + 'A'.repeat(149), key(k, { multi: { 1: ['A', 'C'] } }));
    expect(s.correct).toBe(150);
  });
  it('explains exactly the questions whose outcome changed', () => {
    const prov = key(k), fin = key('B' + k.slice(1), { dropped: [3] });
    const ans = 'B' + '-' + 'A'.repeat(148);
    const a = scoreSheet(ans, prov), b = scoreSheet(ans, fin);
    const ex = explainChange(ans, prov, fin, a.outcomes, b.outcomes);
    expect(ex.map((e) => e.question)).toEqual([1, 3]);
    expect(ex.reduce((x, e) => x + e.marksDelta, 0)).toBe((b.quarters - a.quarters) / 4);
  });
});

describe('normalisation (versioned formula, 2 dp)', () => {
  it('matches the brief formula', () => {
    const s1 = stats([40, 80, 120].map((x) => x * 4)); // raw 40, 80, 120
    const s2 = stats([20, 30, 40].map((x) => x * 4));
    const all = combine([s1, s2]);
    const p = { shifts: { '1': { mean: s1.mean, sd: s1.sd, n: 3 }, '2': { mean: s2.mean, sd: s2.sd, n: 3 } }, overall: { mean: all.mean, sd: all.sd, n: 6 } };
    const expected = round2(((120 - s1.mean) / s1.sd) * all.sd + all.mean);
    expect(normalise(120 * 4, 1, p)).toBe(expected);
    expect(s1.mean).toBeCloseTo(80);
    expect(s1.sd).toBeCloseTo(Math.sqrt(((40 ** 2) * 2) / 3));
  });
  it('stats are exact and independent of input order', () => {
    const r = rng(1);
    const xs = Array.from({ length: 5000 }, () => r.int(-150, 600));
    expect(stats(xs)).toEqual(stats([...xs].reverse()));
  });
  it('rounds half away from zero despite binary floating point', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2.675)).toBe(2.68);
  });
  it('zero-SD shift maps to the overall mean', () => {
    const p = { shifts: { '1': { mean: 50, sd: 0, n: 2 } }, overall: { mean: 61.234, sd: 10, n: 4 } };
    expect(normalise(200, 1, p)).toBe(61.23);
  });
});

describe('merit and selection', () => {
  it('ties: fewer wrong answers, then earlier date of birth, then application number', () => {
    const rows = [
      { applicantId: 'a', normalised: 80, wrong: 5, dob: '2000-01-01', applicationNo: 'A3' },
      { applicantId: 'b', normalised: 80, wrong: 3, dob: '2001-01-01', applicationNo: 'A2' },
      { applicantId: 'c', normalised: 80, wrong: 3, dob: '1999-01-01', applicationNo: 'A1' },
      { applicantId: 'd', normalised: 90, wrong: 9, dob: '2003-01-01', applicationNo: 'A4' },
      { applicantId: 'e', normalised: 80, wrong: 3, dob: '1999-01-01', applicationNo: 'A0' },
    ];
    expect(meritOrder(rows).map((r) => r.applicantId)).toEqual(['d', 'e', 'c', 'b', 'a']);
  });
  it('selection fills vacancies in merit order over preferences', () => {
    const sel = selectCandidates([{ applicantId: '1', deptPrefs: ['X'] }, { applicantId: '2', deptPrefs: ['X', 'Y'] }, { applicantId: '3', deptPrefs: [] }, { applicantId: '4', deptPrefs: ['Y'] }], { X: 1, Y: 1 });
    expect([...sel.entries()]).toEqual([['1', 'X'], ['2', 'Y']]);
  });
});

describe('allocation algorithm at full scale (9 lakh)', () => {
  it('fills 9,00,000 candidates without overfilling, meets accessibility, and is reproducible', () => {
    const r = rng(2026);
    const plan = makeExamPlan(r, 900_000);
    const apps = makeApplicants(r, 900_000, plan.districts, [], 1);
    const cands: AllocCandidate[] = apps.map((a, i) => ({ id: a.applicationNo, appliedAt: 1_700_000_000_000 + i * 1000, prefs: a.districtPrefs, groundFloor: a.groundFloor, scribe: a.scribe }));
    const centres: AllocCentre[] = plan.centres;
    const t0 = Date.now();
    const a = allocate(cands, centres);
    const ms = Date.now() - t0;
    const b = allocate([...cands].reverse(), [...centres].reverse()); // same data, different input order
    expect(a.outputHash).toBe(b.outputHash);
    expect(a.unallocated).toHaveLength(0);
    expect(a.placements).toHaveLength(900_000);
    const cap = new Map(centres.map((c) => [c.id, c]));
    const used = new Map<string, number>();
    const seats = new Set<string>();
    const byId = new Map(cands.map((c) => [c.id, c]));
    for (const p of a.placements) {
      const k = `${p.centreId}|${p.shift}`;
      used.set(k, (used.get(k) ?? 0) + 1);
      const seat = `${k}|${p.seatNo}`;
      expect(seats.has(seat)).toBe(false);
      seats.add(seat);
      const c = cap.get(p.centreId)!;
      expect(p.seatNo).toBeLessThanOrEqual(c.capacity);
      const cand = byId.get(p.applicantId)!;
      if (cand.groundFloor || cand.scribe) expect(p.seatNo).toBeLessThanOrEqual(c.groundFloorSeats);
    }
    for (const [k, n] of used) expect(n).toBeLessThanOrEqual(cap.get(k.split('|')[0])!.capacity);
    console.log(`allocation of 9 lakh: ${ms} ms, ${a.placements.filter((p) => p.outsidePreference).length} outside preferences, ${plan.centres.length} centres`);
  }, 300_000);
});

describe('answer sheets', () => {
  it('round-trips, detects corruption, sends faint marks to review', () => {
    const s = makeSheet('S1', '1000001', 1, 'A'.repeat(149) + '-', [7]);
    const buf = encodeSheet(s);
    const back = decodeSheet(buf);
    const omr = readOmr(back);
    expect(omr.ambiguous).toEqual([7]);
    const bad = Buffer.from(buf);
    bad[60] = 0x23;
    expect(() => decodeSheet(bad)).toThrow(CorruptSheetError);
    expect(() => decodeSheet(buf.subarray(0, buf.length / 2))).toThrow(CorruptSheetError);
  });
});

describe('event versioning (scenario 17)', () => {
  const v1 = makeEnvelope('scoring', EV.SheetScored, 1, 's', { sheetId: 's', applicantId: 'a', rollNo: 'r', shift: 1, keyId: 'k', score: 97.5, correct: 100, wrong: 10, blank: 40 }, new Date());
  const v2 = makeEnvelope('scoring', EV.SheetScored, 2, 's', { sheetId: 's', applicantId: 'a', rollNo: 'r', shift: 1, keyId: 'k', score: 97.5, correct: 100, wrong: 10, blank: 40, keyVersion: 2, keyStage: 'final', rawQuarters: 390, dropped: 0, outcomes: 'C' }, new Date());
  it('a v2 consumer upcasts v1 messages', () => {
    expect(upcast<any>(v1, 2)).toMatchObject({ rawQuarters: 390, dropped: 0, score: 97.5 });
  });
  it('a v1 consumer reads v2 messages (additive change: every v1 field is still there)', () => {
    const legacyRead = (p: any) => ({ id: p.sheetId, score: p.score, correct: p.correct });
    expect(legacyRead(upcast<any>(v2, 1))).toEqual({ id: 's', score: 97.5, correct: 100 });
  });
});

describe('plumbing', () => {
  it('topic patterns', () => {
    expect(topicMatches('#', 'a.b.c')).toBe(true);
    expect(topicMatches('scoring.*.scored', 'scoring.sheet.scored')).toBe(true);
    expect(topicMatches('scoring.*', 'scoring.sheet.scored')).toBe(false);
    expect(topicMatches('scoring.#', 'scoring.sheet.scored')).toBe(true);
  });
  it('department signature verifies, tampering does not', () => {
    const body = JSON.stringify({ a: 1 });
    const sig = signWebhook('secret-0123456789abcdef', body, 1700000000);
    const [, t, v] = /^t=(\d+),v1=(.+)$/.exec(sig)!;
    expect(hmacVerify('secret-0123456789abcdef', `${t}.${body}`, v)).toBe(true);
    expect(hmacVerify('secret-0123456789abcdef', `${t}.${body} `, v)).toBe(false);
  });
});
