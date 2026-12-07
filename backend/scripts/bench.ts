/**
 * Single-core costs of the bulk steps, for the capacity numbers in docs/operations.md.
 *   npx tsx scripts/bench.ts
 */
import { allocate, type AllocCandidate } from '../src/services/allocation/algorithm.js';
import { renderAdmitCard } from '../src/services/allocation/pdf.js';
import { scoreSheet, type AnswerKey } from '../src/services/scoring/engine.js';
import { encodeSheet, decodeSheet, makeSheet, readOmr } from '../src/shared/sheet-format.js';
import { makeApplicants, makeExamPlan } from '../src/scenarios/fixtures.js';
import { rng } from '../src/shared/rng.js';

const time = async <T>(fn: () => T | Promise<T>) => { const t = performance.now(); const v = await fn(); return { v, ms: performance.now() - t }; };
const out: Record<string, unknown> = {};

// 1. Allocation, 9 lakh candidates, 450 centres
{
  const r = rng(1);
  const plan = makeExamPlan(r, 900_000);
  const apps = makeApplicants(r, 900_000, plan.districts, [], 1);
  const cands: AllocCandidate[] = apps.map((a, i) => ({ id: a.applicationNo, appliedAt: 1_700_000_000_000 + i * 1000, prefs: a.districtPrefs, groundFloor: a.groundFloor, scribe: a.scribe }));
  const { v, ms } = await time(() => allocate(cands, plan.centres));
  out.allocation9Lakh = { centres: plan.centres.length, placed: v.placements.length, seconds: +(ms / 1000).toFixed(1) };
}

// 2. Admit card PDF (with QR), per card
{
  const photo = undefined;
  const n = 200;
  const { ms } = await time(async () => {
    for (let i = 0; i < n; i++) await renderAdmitCard({ cardId: `c${i}`, version: 1, applicationNo: `APP${i}`, rollNo: `${10000000 + i}`, name: 'Test Candidate', dob: '2000-01-01', centreName: 'Centre', centreAddress: 'Address', district: 'D01', shift: 1, shiftTime: '09:30', seatNo: i, groundFloor: false, scribe: false, verifyUrl: `https://x/verify/${i}`, photo });
  });
  out.admitCardPdf = { cards: n, msPerCard: +(ms / n).toFixed(2), cardsPerSecondPerCore: Math.round(n / (ms / 1000)) };
}

// 3. Sheet decode + OMR read, and scoring against a key
{
  const r = rng(2);
  const ans = () => Array.from({ length: 150 }, () => 'ABCD'[r.int(0, 3)]).join('');
  const key: AnswerKey = Array.from({ length: 150 }, (_, i) => ({ q: i + 1, accept: ['A'], dropped: false }));
  const sheets = Array.from({ length: 5000 }, (_, i) => encodeSheet(makeSheet(`S${i}`, `${i}`, 1, ans())));
  const read = await time(() => { for (const b of sheets) readOmr(decodeSheet(b)); });
  const answers = Array.from({ length: 100_000 }, ans);
  const score = await time(() => { for (const a of answers) scoreSheet(a, key); });
  out.omr = { sheets: sheets.length, sheetsPerSecondPerCore: Math.round(sheets.length / (read.ms / 1000)) };
  out.scoring = { sheets: answers.length, sheetsPerSecondPerCore: Math.round(answers.length / (score.ms / 1000)) };
}

console.log(JSON.stringify(out, null, 2));
