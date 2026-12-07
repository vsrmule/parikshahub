import { sha256 } from '../../shared/hash.js';
import { QUESTIONS } from '../../shared/sheet-format.js';

/**
 * Pure scoring, normalisation and merit. Marks are kept in QUARTER points
 * (+4 correct, -1 wrong) so every sum is exact integer arithmetic; only the
 * final normalised mark is a decimal, rounded once to 2 places.
 */
export interface KeyQuestion { q: number; accept: string[]; dropped: boolean }
export type AnswerKey = KeyQuestion[];

export interface SheetScore { correct: number; wrong: number; blank: number; dropped: number; quarters: number; outcomes: string }

/** outcomes: one char per question — C correct, W wrong, B blank, D dropped (everyone +1). */
export function scoreSheet(answers: string, key: AnswerKey): SheetScore {
  if (key.length !== QUESTIONS) throw new Error(`key must have ${QUESTIONS} questions`);
  let correct = 0, wrong = 0, blank = 0, dropped = 0, out = '';
  for (let i = 0; i < QUESTIONS; i++) {
    const k = key[i];
    const a = answers[i] ?? '-';
    if (k.dropped) { dropped++; out += 'D'; continue; }
    if (a === '-') { blank++; out += 'B'; continue; }
    if (a !== '*' && k.accept.includes(a)) { correct++; out += 'C'; continue; }
    wrong++; out += 'W'; // includes '*' (more than one bubble marked)
  }
  return { correct, wrong, blank, dropped, quarters: 4 * (correct + dropped) - wrong, outcomes: out };
}

export interface ShiftStats { n: number; sumQ: number; sumQ2: number; mean: number; sd: number }

export function stats(quarters: number[]): ShiftStats {
  let s = 0, s2 = 0;
  for (const q of quarters) { s += q; s2 += q * q; }
  const n = quarters.length;
  if (!n) return { n: 0, sumQ: 0, sumQ2: 0, mean: 0, sd: 0 };
  const meanQ = s / n;
  const varQ = Math.max(0, s2 / n - meanQ * meanQ); // population variance, exact sums
  return { n, sumQ: s, sumQ2: s2, mean: meanQ / 4, sd: Math.sqrt(varQ) / 4 };
}

export function combine(parts: ShiftStats[]): ShiftStats {
  const n = parts.reduce((a, p) => a + p.n, 0);
  const s = parts.reduce((a, p) => a + p.sumQ, 0);
  const s2 = parts.reduce((a, p) => a + p.sumQ2, 0);
  if (!n) return { n: 0, sumQ: 0, sumQ2: 0, mean: 0, sd: 0 };
  const meanQ = s / n;
  return { n, sumQ: s, sumQ2: s2, mean: meanQ / 4, sd: Math.sqrt(Math.max(0, s2 / n - meanQ * meanQ)) / 4 };
}

/** Round half away from zero to 2 dp, robust to binary float noise (e.g. 1.005). */
export function round2(x: number): number {
  const v = Math.round(Math.abs(x) * 100 + 1e-7) / 100;
  return x < 0 ? -v : v;
}

export interface NormParams { shifts: Record<string, { mean: number; sd: number; n: number }>; overall: { mean: number; sd: number; n: number } }

/**
 * normalised = (raw − shift mean) ÷ shift SD × overall SD + overall mean, to 2 dp.
 * A shift whose SD is 0 (everyone scored the same) maps to the overall mean.
 */
export function normalise(rawQuarters: number, shift: number, p: NormParams): number {
  const s = p.shifts[String(shift)];
  if (!s) throw new Error(`no normalisation parameters for shift ${shift}`);
  const raw = rawQuarters / 4;
  if (s.sd === 0) return round2(p.overall.mean);
  return round2(((raw - s.mean) / s.sd) * p.overall.sd + p.overall.mean);
}

export interface MeritInput { applicantId: string; normalised: number; wrong: number; dob: string; applicationNo: string }

/**
 * Merit order: higher normalised first; ties by fewer wrong answers, then
 * earlier date of birth (older first). The brief stops there; a complete tie
 * after that is broken by application number so the order is total and
 * reproducible (decision recorded in docs/solution.md).
 */
export function meritOrder(rows: MeritInput[]): MeritInput[] {
  return [...rows].sort((a, b) =>
    b.normalised - a.normalised || a.wrong - b.wrong || (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) || (a.applicationNo < b.applicationNo ? -1 : 1));
}

export function meritHash(ranked: { applicantId: string; rank: number; normalised: number; selectedDept?: string | null }[]): string {
  return sha256(ranked.map((r) => `${r.rank}|${r.applicantId}|${r.normalised.toFixed(2)}|${r.selectedDept ?? ''}`).join('\n'));
}

/** Serial dictatorship in merit order over department preferences (empty prefs = any department, in code order). */
export function selectCandidates(ranked: { applicantId: string; deptPrefs: string[] }[], vacancies: Record<string, number>): Map<string, string> {
  const left = { ...vacancies };
  const depts = Object.keys(left).sort();
  let remaining = Object.values(left).reduce((a, b) => a + b, 0);
  const out = new Map<string, string>();
  for (const c of ranked) {
    if (remaining <= 0) break;
    const prefs = c.deptPrefs.length ? c.deptPrefs : depts;
    const d = prefs.find((x) => (left[x] ?? 0) > 0);
    if (!d) continue;
    left[d]--; remaining--;
    out.set(c.applicantId, d);
  }
  return out;
}

/** Why marks changed between two scorings of the same answers (for candidates and the helpdesk). */
export function explainChange(answers: string, fromKey: AnswerKey, toKey: AnswerKey, fromOutcomes: string, toOutcomes: string) {
  const delta = (o: string) => (o === 'C' || o === 'D' ? 1 : o === 'W' ? -0.25 : 0);
  const items = [];
  for (let i = 0; i < fromOutcomes.length; i++) {
    if (fromOutcomes[i] === toOutcomes[i]) continue;
    const f = fromKey[i], t = toKey[i];
    const what = t.dropped ? 'question dropped: every candidate gets +1'
      : `answer key changed from ${f.accept.join('/') || '—'} to ${t.accept.join('/')}`;
    items.push({ question: i + 1, yourAnswer: answers[i] === '-' ? 'blank' : answers[i], change: what, before: fromOutcomes[i], after: toOutcomes[i], marksDelta: delta(toOutcomes[i]) - delta(fromOutcomes[i]) });
  }
  return items;
}
