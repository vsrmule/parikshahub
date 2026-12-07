import { eventually } from '../client/api.js';
import { uploadBatch, type HubSheet } from '../simulators/hub.js';
import { OPTIONS, QUESTIONS } from '../shared/sheet-format.js';
import type { Rng } from '../shared/rng.js';
import { type Ctx, PASSWORD, assert } from './ctx.js';

/**
 * Building blocks shared by the scenarios and the demo seeder. Everything goes
 * through the public API as the matching role, exactly as people would.
 */
export async function loginAll(ctx: Ctx) {
  for (const u of ['admin', 'controller', 'finance', 'expert', 'reviewer', 'helpdesk', 'hub-HUB01', 'hub-HUB02']) await ctx.api.loginStaff(u, PASSWORD);
}

export interface Applicant { applicationNo: string; name: string; dob: string; phone: string; districtPrefs: string[]; groundFloor: boolean; scribe: boolean; category: string; deptPrefs: string[] }
export interface Exam {
  districts: string[];
  centres: { id: string; district: string; capacity: number; groundFloorSeats: number; scribeSeats: number }[];
  departments: { id: string; name: string; vacancies: number }[];
  applicants: Applicant[];
  roster: { applicantId: string; rollNo: string; centreId: string; shift: number; applicationNo: string; dob: string }[];
  keys: Record<number, string>;            // provisional key answers per shift
  absent: Set<string>;                     // roll numbers
  sheets: HubSheet[];
}

export const pad = (n: number, w: number) => String(n).padStart(w, '0');
const FIRST = ['Asha', 'Ravi', 'Meena', 'Arjun', 'Lakshmi', 'Kiran', 'Divya', 'Suresh', 'Anita', 'Vikram', 'Priya', 'Naveen', 'Kavya', 'Rahul', 'Sneha'];
const LAST = ['Rao', 'Reddy', 'Naidu', 'Sharma', 'Iyer', 'Gowda', 'Pillai', 'Kumar', 'Das', 'Patil'];

export function makeExamPlan(r: Rng, applicants: number) {
  const nd = Math.min(30, Math.max(3, Math.ceil(applicants / 30000)));
  const districts = Array.from({ length: nd }, (_, i) => `D${pad(i + 1, 2)}`);
  const perDistrict = Math.min(15, Math.max(3, Math.ceil(applicants / nd / 2000)));
  // ~30% spare capacity overall; centres between 40% and 160% of the average size.
  const avg = Math.ceil((applicants * 1.3) / (nd * perDistrict * 3));
  const centres = districts.flatMap((d, di) => Array.from({ length: perDistrict }, (_, ci) => {
    const capacity = Math.max(10, Math.round(avg * (0.4 + r.next() * 1.2)));
    return { id: `C${pad(di + 1, 2)}${pad(ci + 1, 2)}`, name: `Govt High School ${d}-${ci + 1}`, district: d, address: `Main Road, ${d}`, capacity,
      groundFloorSeats: Math.max(2, Math.round(capacity * 0.2)), scribeSeats: Math.max(1, Math.round(capacity * 0.05)) };
  }));
  const departments = Array.from({ length: 4 }, (_, i) => ({ id: `DEPT${pad(i + 1, 2)}`, name: ['Revenue', 'Police', 'Health', 'Education'][i], vacancies: Math.max(2, Math.round(applicants * 0.025)) }));
  return { districts, centres, departments };
}

export function makeApplicants(r: Rng, n: number, districts: string[], depts: string[], seed: number, startIndex = 0): Applicant[] {
  return Array.from({ length: n }, (_, k) => {
    const i = startIndex + k;
    const prefs = r.shuffle([...districts]).slice(0, 3);
    while (prefs.length < 3) prefs.push(districts[prefs.length % districts.length]);
    const scribe = r.chance(0.01);
    return {
      applicationNo: `APP${seed}${pad(i, 7)}`, name: `${r.pick(FIRST)} ${r.pick(LAST)}`,
      dob: `${r.int(1990, 2004)}-${pad(r.int(1, 12), 2)}-${pad(r.int(1, 28), 2)}`,
      phone: `9${pad(seed % 100, 2)}${pad(i, 7)}`, districtPrefs: prefs, groundFloor: scribe || r.chance(0.03), scribe,
      category: r.chance(0.1) ? 'SC' : 'GEN', deptPrefs: r.shuffle([...depts]).slice(0, r.int(0, depts.length)),
    };
  });
}

/** Centres, departments (+ signed endpoints), applicants with fees settled, seats allocated. */
export async function setupExam(ctx: Ctx, o: { applicants?: number; allocate?: boolean } = {}): Promise<Exam> {
  const api = ctx.api;
  await loginAll(ctx);
  const n = o.applicants ?? ctx.scale;
  const plan = makeExamPlan(ctx.rng, n);
  await api.ok('POST', '/api/allocation/admin/centres/bulk', { centres: plan.centres }, { as: 'controller' });
  await api.ok('POST', '/api/scoring/admin/departments', { departments: plan.departments }, { as: 'admin' });
  await api.ok('POST', '/api/notification/admin/departments/endpoints', {
    endpoints: plan.departments.map((d) => ({ departmentId: d.id, name: d.name, url: `${ctx.sims.department}/hooks/${d.id}`, secret: `dept-secret-${d.id}-0123456789` })),
  }, { as: 'admin' });
  const applicants = makeApplicants(ctx.rng, n, plan.districts, plan.departments.map((d) => d.id), ctx.seed);
  const t0 = Date.UTC(2026, 9, 1);
  for (let i = 0; i < applicants.length; i += 2000) {
    const part = applicants.slice(i, i + 2000).map((a, j) => ({
      ...a, email: `${a.applicationNo.toLowerCase()}@example.test`, password: PASSWORD, appliedAt: new Date(t0 + (i + j) * 60_000 + ctx.rng.int(0, 59_000)).toISOString(),
    }));
    await api.ok('POST', '/api/registration/admin/applicants/bulk', { applicants: part }, { as: 'admin', timeoutMs: 600_000 });
    const payers = part.filter((a) => a.category !== 'SC' && !a.groundFloor && !a.scribe).map((a) => a.applicationNo);
    await api.ok('POST', '/api/registration/admin/payments/offline', { applicationNos: payers }, { as: 'finance', timeoutMs: 600_000 });
  }
  ctx.log(`registered ${n} applicants, ${plan.centres.length} centres in ${plan.districts.length} districts`);
  const exam: Exam = { ...plan, applicants, roster: [], keys: {}, absent: new Set(), sheets: [] };
  if (o.allocate !== false) await allocate(ctx, exam);
  return exam;
}

export async function allocate(ctx: Ctx, exam: Exam, mode: 'commit' | 'verify' = 'commit') {
  const api = ctx.api;
  await eventually('allocation knows every fee-confirmed applicant', async () => {
    await ctx.harness.settle();
    const r = await api.ok('GET', '/api/allocation/admin/allocation/readiness', undefined, { as: 'controller' });
    return r.feeOk === exam.applicants.length;
  }, ctx.waitMs, 300);
  const { runId } = await api.ok('POST', '/api/allocation/admin/allocation/runs', { mode }, { as: 'controller' });
  const run = await eventually('allocation run completes', async () => {
    await ctx.harness.settle();
    const x = await api.ok('GET', `/api/allocation/admin/allocation/runs/${runId}`, undefined, { as: 'controller' });
    return x.status === 'completed' && x;
  }, ctx.waitMs, 300);
  if (mode === 'commit') exam.roster = await fetchRoster(ctx);
  return run;
}

export async function fetchRoster(ctx: Ctx) {
  const out: Exam['roster'] = [];
  let after = '';
  for (;;) {
    const page = await ctx.api.ok('GET', `/api/allocation/admin/assignments?after=${after}&limit=10000`, undefined, { as: 'controller' });
    for (const x of page) out.push({ applicantId: x.applicant_id, rollNo: x.roll_no, centreId: x.centre_id, shift: x.shift, applicationNo: x.application_no, dob: x.dob, seatNo: x.seat_no } as any);
    if (page.length < 10000) return out;
    after = page[page.length - 1].roll_no;
  }
}

export async function releaseCards(ctx: Ctx, wait = true) {
  await ctx.api.ok('POST', '/api/allocation/admin/admit-cards/release', {}, { as: 'controller' });
  if (!wait) return;
  return eventually('all admit cards generated', async () => {
    await ctx.harness.settle();
    const p = await ctx.api.ok('GET', '/api/allocation/admin/admit-cards/progress', undefined, { as: 'controller' });
    return p.releasedAt && p.pending === 0 && p.ready > 0 && p;
  }, ctx.waitMs, 300);
}

// ------------------------------------------------------------------ exam day, scanning
export function makeKey(r: Rng) {
  return Array.from({ length: QUESTIONS }, () => r.pick(OPTIONS)).join('');
}

export function answersFor(r: Rng, key: string) {
  const ability = 0.3 + r.next() * 0.6;
  let s = '';
  for (let i = 0; i < QUESTIONS; i++) {
    const x = r.next();
    if (x < ability) s += key[i];
    else if (x < ability + 0.12) s += '-';
    else s += r.pick(OPTIONS.filter((o) => o !== key[i]));
  }
  return s;
}

/** Attendance for every centre/shift (absent ~3%), then one sheet per present candidate. */
export async function holdExam(ctx: Ctx, exam: Exam, o: { absentRate?: number; postAttendance?: boolean } = {}) {
  for (const s of [1, 2, 3]) exam.keys[s] = exam.keys[s] ?? makeKey(ctx.rng);
  exam.absent = new Set(exam.roster.filter(() => ctx.rng.chance(o.absentRate ?? 0.03)).map((x) => x.rollNo));
  exam.sheets = exam.roster.filter((x) => !exam.absent.has(x.rollNo)).map((x) => ({ sheetId: `SH${x.shift}${x.rollNo}`, rollNo: x.rollNo, shift: x.shift, answers: answersFor(ctx.rng, exam.keys[x.shift]) }));
  if (o.postAttendance !== false) await postAttendance(ctx, exam);
}

export async function postAttendance(ctx: Ctx, exam: Exam, final = true) {
  const groups = new Map<string, Exam['roster']>();
  for (const x of exam.roster) {
    const k = `${x.centreId}|${x.shift}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(x);
  }
  const at = new Date(Date.UTC(2026, 11, 19, 10)).toISOString();
  for (const [k, xs] of groups) {
    const [centreId, shift] = k.split('|');
    await ctx.api.ok('POST', '/api/scanning/attendance', {
      centreId, shift: Number(shift), final, records: xs.map((x) => ({ rollNo: x.rollNo, present: !exam.absent.has(x.rollNo), recordedAt: at })),
    }, { as: 'admin' });
  }
}

export async function uploadSheets(ctx: Ctx, sheets: HubSheet[], batchPrefix: string, hub = 'hub-HUB01') {
  for (let i = 0; i < sheets.length; i += 500) {
    await uploadBatch(ctx.api, hub, `${batchPrefix}-${i / 500}`, sheets.slice(i, i + 500));
  }
}

export function keyBody(shift: number, answers: string, stage: 'provisional' | 'final', extra: { dropped?: number[]; multi?: Record<number, string[]>; reason?: string; objectionDeadline?: string } = {}) {
  return {
    shift, stage, reason: extra.reason ?? (stage === 'provisional' ? 'provisional key' : 'final key after objections'),
    objectionDeadline: extra.objectionDeadline,
    questions: Array.from({ length: QUESTIONS }, (_, i) => ({ q: i + 1, accept: extra.multi?.[i + 1] ?? [answers[i]], dropped: extra.dropped?.includes(i + 1) ?? false })),
  };
}

export async function serverNow(ctx: Ctx) {
  return new Date((await ctx.api.ok('GET', '/api/admin/clock')).now).getTime();
}
export async function advance(ctx: Ctx, ms: number) {
  await ctx.api.ok('POST', '/api/admin/clock', { advanceMs: ms }, { as: 'admin' });
}

export async function publishProvisionalKeys(ctx: Ctx, exam: Exam) {
  const deadline = new Date((await serverNow(ctx)) + 3600_000).toISOString();
  for (const s of [1, 2, 3]) await ctx.api.ok('POST', '/api/scoring/expert/keys', keyBody(s, exam.keys[s], 'provisional', { objectionDeadline: deadline }), { as: 'expert' });
}

export async function waitScanningClosed(ctx: Ctx) {
  return eventually('scanning closes every shift and scoring catches up', async () => {
    await ctx.harness.settle();
    const st = await ctx.api.ok('GET', '/api/scoring/admin/scoring/status', undefined, { as: 'admin' });
    return st.shifts.length > 0 && st.shifts.every((s: any) => !s.problems.some((p: string) => p.includes('scanning'))) && st;
  }, ctx.waitMs, 300);
}

/** Publishes final keys. Shift 1 optionally gets the scenario-10 revision: 3 answers changed, 1 question dropped. */
export async function publishFinalKeys(ctx: Ctx, exam: Exam, o: { revise?: boolean } = {}) {
  const changes: Record<number, { changed: number[]; dropped: number[] }> = {};
  for (const s of [1, 2, 3]) {
    let ans = exam.keys[s];
    const ch = { changed: [] as number[], dropped: [] as number[] };
    if (o.revise && s === 1) {
      ch.changed = [5, 17, 42];
      ch.dropped = [99];
      ans = ans.split('').map((a, i) => (ch.changed.includes(i + 1) ? OPTIONS[(OPTIONS.indexOf(a as any) + 1) % 4] : a)).join('');
    }
    changes[s] = ch;
    await ctx.api.ok('POST', '/api/scoring/expert/keys', keyBody(s, ans, 'final', { dropped: ch.dropped, reason: o.revise && s === 1 ? 'Q5, Q17, Q42 corrected; Q99 dropped (ambiguous)' : undefined }), { as: 'expert' });
  }
  return changes;
}

export async function waitAllScored(ctx: Ctx) {
  return eventually('every sheet scored against the final keys', async () => {
    await ctx.harness.settle();
    const st = await ctx.api.ok('GET', '/api/scoring/admin/scoring/status', undefined, { as: 'admin' });
    return st.shifts.every((s: any) => s.ready) && st;
  }, ctx.waitMs, 300);
}

/** Request a revision for the next whole minute (>= 60 s ahead), wait until sealed. Returns publishAt. */
export async function requestRevision(ctx: Ctx, reason: string, normalisationOverride?: Record<string, { mean: number; sd: number }>) {
  const now = await serverNow(ctx);
  const publishAt = new Date(Math.ceil((now + 90_000) / 60_000) * 60_000).toISOString();
  const { revision } = await ctx.api.ok('POST', '/api/scoring/admin/results/revisions', { publishAt, reason, normalisationOverride }, { as: 'admin' });
  await eventually(`revision ${revision} sealed`, async () => {
    await ctx.harness.settle();
    const st = await ctx.api.ok('GET', '/api/scoring/admin/scoring/status', undefined, { as: 'admin' });
    const rv = st.revisions.find((x: any) => x.number === revision);
    assert(rv?.status !== 'blocked', 'revision blocked', rv);
    return rv?.status === 'sealed';
  }, ctx.waitMs, 300);
  // and the read model holds all of it
  await eventually('read model has the whole revision', async () => {
    await ctx.harness.settle();
    const m = await ctx.api.ok('GET', '/api/results/results/meta');
    return m.next?.publishAt === publishAt || m.current?.revision === revision;
  }, ctx.waitMs, 300);
  return { revision, publishAt };
}

export async function goLive(ctx: Ctx, publishAt: string) {
  const now = await serverNow(ctx);
  await advance(ctx, new Date(publishAt).getTime() - now + 1000);
}

/** The whole pipeline up to a published first result. */
export async function examToResult(ctx: Ctx, o: { revise?: boolean; override?: Record<string, { mean: number; sd: number }>; cards?: boolean } = {}) {
  const exam = await setupExam(ctx);
  if (o.cards) await releaseCards(ctx);
  await holdExam(ctx, exam);
  await uploadSheets(ctx, exam.sheets, `B${ctx.seed}`);
  await publishProvisionalKeys(ctx, exam);
  await waitScanningClosed(ctx);
  await advance(ctx, 3600_000 + 60_000);
  const changes = await publishFinalKeys(ctx, exam, { revise: o.revise });
  await waitAllScored(ctx);
  const rev = await requestRevision(ctx, 'Final result', o.override);
  await goLive(ctx, rev.publishAt);
  await ctx.harness.settle();
  return { exam, changes, ...rev };
}

export async function lookup(ctx: Ctx, rollNo: string, dob: string) {
  return ctx.api.req('POST', '/api/results/results/lookup', { rollNo, dob });
}

export async function invariants(ctx: Ctx) {
  await ctx.harness.settle();
  const r = await ctx.api.ok('GET', '/api/admin/invariants', undefined, { as: 'admin' });
  const failed = r.checks.filter((c: any) => !c.ok);
  assert(failed.length === 0, 'invariants violated', failed);
  return r.checks.length as number;
}
