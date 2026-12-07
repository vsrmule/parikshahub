import { eventually } from '../client/api.js';
import { type Ctx, assert, sim, PASSWORD, inWaves } from './ctx.js';
import {
  loginAll, setupExam, allocate, fetchRoster, releaseCards, holdExam, postAttendance, uploadSheets, publishProvisionalKeys,
  waitScanningClosed, advance, publishFinalKeys, waitAllScored, requestRevision, goLive, examToResult, lookup, invariants, answersFor, makeKey, serverNow,
} from './fixtures.js';
import { uploadBatch } from '../simulators/hub.js';

type Scenario = { title: string; run: (ctx: Ctx) => Promise<Record<string, unknown>> };

const cardProgress = (ctx: Ctx) => ctx.api.ok('GET', '/api/allocation/admin/admit-cards/progress', undefined, { as: 'controller' });
const candidateLogin = async (ctx: Ctx, appNo: string) => { await ctx.api.loginCandidate(appNo, PASSWORD); return appNo; };
const admitStatus = (ctx: Ctx, appNo: string) => ctx.api.ok('GET', '/api/results/admit-cards/me', undefined, { as: appNo });
const verify = async (ctx: Ctx, path: string) => (await ctx.api.req('GET', `/api/results${path}`)).body;

export const SCENARIOS: Record<number, Scenario> = {
  // ------------------------------------------------------------------------------------------------ 1
  1: {
    title: 'Payment: gateway times out, then sends the success callback twice, one an hour late',
    async run(ctx) {
      const api = ctx.api;
      await loginAll(ctx);
      const reg = await api.ok('POST', '/api/registration/applicants', {
        name: 'Scenario One', dob: '2001-05-06', phone: `98${String(ctx.seed).padStart(8, '0')}`, email: 's1@example.test',
        districtPrefs: ['D01', 'D02', 'D03'], password: PASSWORD,
      });
      api.tokens.s1 = reg.token;
      // Gateway: initiation times out; the candidate pays after the timeout; callback sent twice, the 2nd held back.
      await sim(ctx, 'payment', '/control', { initiateTimeout: true, autoPayMs: 5500, duplicateCallbacks: 2, holdLastCallback: true, statusLagMs: 0 });
      const first = await api.ok('POST', '/api/registration/payments/exam-fee', undefined, { as: 's1', timeoutMs: 30_000 });
      assert(first.status === 'pending', 'first attempt left pending after gateway timeout', first);
      // The candidate gets impatient and presses Pay again while the first attempt is unresolved.
      const second = await api.ok('POST', '/api/registration/payments/exam-fee', undefined, { as: 's1', timeoutMs: 30_000 });
      assert(second.status === 'paid' || second.paymentId === first.paymentId, 'retry resumes the same attempt instead of charging again', { first, second });
      await eventually('fee confirmed', async () => (await api.ok('GET', '/api/registration/applicants/me', undefined, { as: 's1' })).fee_status === 'paid', ctx.waitMs);
      // One hour later, the held duplicate callback arrives.
      await advance(ctx, 3600_000);
      const rel = await sim(ctx, 'payment', '/control/release', {});
      await ctx.harness.settle();
      const mine = await api.ok('GET', '/api/registration/payments/mine', undefined, { as: 's1' });
      const succeeded = mine.filter((p: any) => p.status === 'succeeded');
      const ledger = await sim(ctx, 'payment', '/ledger');
      const refs = new Set(mine.map((p: any) => `PH-${p.id}`));
      const charges = ledger.payments.filter((p: any) => refs.has(p.ref)).reduce((a: number, p: any) => a + p.charges - p.refunds, 0);
      assert(succeeded.length === 1, 'exactly one successful payment recorded', mine);
      assert(charges === 1, 'gateway ledger: candidate charged exactly once (net of refunds)', ledger);
      await sim(ctx, 'payment', '/control', { initiateTimeout: false, duplicateCallbacks: 1, holdLastCallback: false, autoPayMs: 50 });
      return { attempts: mine.length, netCharges: charges, lateCallbacksReleased: rel.released, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 2
  2: {
    title: 'Allocation: no centre overfilled, accessibility met, re-run gives an identical result',
    async run(ctx) {
      const exam = await setupExam(ctx);
      const commit = (await ctx.api.ok('GET', '/api/allocation/admin/centres', undefined, { as: 'controller' }));
      const verifyRun = await allocate(ctx, exam, 'verify');
      assert(verifyRun.matches_committed === true, 're-run on the same data gives the identical result', verifyRun);
      assert(exam.roster.length === exam.applicants.length, 'every applicant holds a seat', { seats: exam.roster.length, applicants: exam.applicants.length });
      const access = exam.applicants.filter((a) => a.groundFloor || a.scribe).length;
      for (const c of commit) for (const [, n] of Object.entries(c.occupancy as Record<string, number>)) assert(n <= c.capacity, `centre ${c.id} within capacity`, c);
      return { applicants: exam.applicants.length, accessibilityNeeds: access, outputHash: verifyRun.output_hash, outsidePreference: verifyRun.outside_preference, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 3
  3: {
    title: 'Centre cancelled 3 days before: only its candidates move, cards reissued, old invalid, notified once',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await releaseCards(ctx);
      const byCentre = new Map<string, number>();
      for (const x of exam.roster) byCentre.set(x.centreId, (byCentre.get(x.centreId) ?? 0) + 1);
      const [victim] = [...byCentre.entries()].sort((a, b) => b[1] - a[1])[0];
      const affected = exam.roster.filter((x) => x.centreId === victim);
      const before = new Map(exam.roster.map((x: any) => [x.applicantId, `${x.centreId}|${x.shift}|${x.seatNo}`]));
      const sample = affected.slice(0, 15);
      const oldTokens = new Map<string, string>();
      for (const x of sample) { await candidateLogin(ctx, x.applicationNo); oldTokens.set(x.applicationNo, (await admitStatus(ctx, x.applicationNo)).card.verify); }
      await ctx.api.ok('POST', `/api/allocation/admin/centres/${victim}/cancel`, { reason: 'Building declared unsafe' }, { as: 'controller' });
      await eventually('all affected moved and their cards reissued', async () => {
        await ctx.harness.settle();
        const p = await cardProgress(ctx);
        return p.pending === 0 && p.revoked === affected.length;
      }, ctx.waitMs, 300);
      const after = await fetchRoster(ctx);
      let moved = 0, untouched = 0;
      for (const x of after as any[]) {
        const was = before.get(x.applicantId)!;
        if (affected.some((a) => a.applicantId === x.applicantId)) {
          assert(x.centreId !== victim && was.split('|')[1] === String(x.shift), 'moved candidate keeps shift and leaves the cancelled centre', x);
          moved++;
        } else {
          assert(was === `${x.centreId}|${x.shift}|${x.seatNo}`, 'candidate not at the cancelled centre is not disturbed', { was, now: x });
          untouched++;
        }
      }
      for (const x of sample) {
        const old = await verify(ctx, oldTokens.get(x.applicationNo)!);
        assert(old.valid === false, 'old card QR shows INVALID', old);
        const now = await admitStatus(ctx, x.applicationNo);
        assert(now.state === 'ready' && now.cardVersion === 2, 'new card issued', now);
        assert((await verify(ctx, now.card.verify)).valid === true, 'new card QR valid');
      }
      // Notifications: dropped SMS fall back to WhatsApp after the receipt window; never twice on a channel.
      await advance(ctx, 11 * 60_000);
      await ctx.harness.settle();
      const phones = new Set(affected.map((x) => exam.applicants.find((a) => a.applicationNo === x.applicationNo)!.phone));
      const [sms, wa] = await eventually('every moved candidate reached', async () => {
        await ctx.harness.settle();
        const s = await sim(ctx, 'sms', '/recipients');
        const w = await sim(ctx, 'whatsapp', '/recipients');
        return [...phones].every((ph) => (s[ph] ?? 0) + (w[ph] ?? 0) >= 1) && [s, w];
      }, ctx.waitMs, 500);
      for (const ph of phones) assert((sms[ph] ?? 0) <= 1 && (wa[ph] ?? 0) <= 1, 'no duplicate on a channel', { ph, sms: sms[ph], wa: wa[ph] });
      const others = after.filter((x: any) => !affected.some((a) => a.applicantId === x.applicantId)).slice(0, 200);
      for (const x of others) {
        const ph = exam.applicants.find((a) => a.applicationNo === x.applicationNo)!.phone;
        assert(!sms[ph] && !wa[ph], 'unaffected candidates are not messaged', { ph });
      }
      return { cancelledCentre: victim, moved, untouched, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 4
  4: {
    title: 'Admit cards: a worker is killed halfway; the run finishes with no gaps and no duplicates',
    async run(ctx) {
      const exam = await setupExam(ctx);
      const total = exam.roster.length;
      await ctx.harness.stop('admitcard-worker');
      await releaseCards(ctx, false);
      await ctx.harness.start('admitcard-worker', { budget: Math.floor(total / 2) });
      await eventually('about half the cards generated', async () => { await ctx.harness.settle(); return (await cardProgress(ctx)).ready >= Math.floor(total / 3); }, ctx.waitMs, 200);
      await ctx.harness.kill('admitcard-worker');
      const mid = await cardProgress(ctx);
      assert(mid.ready < total, 'run was interrupted part-way', mid);
      ctx.log('worker killed mid-job', mid);
      await ctx.harness.start('admitcard-worker');
      const done = await eventually('run completes after restart', async () => { await ctx.harness.settle(); const p = await cardProgress(ctx); return p.pending === 0 && p; }, ctx.waitMs, 300);
      assert(done.ready === total, 'no gaps: one ready card per seated candidate', { done, total });
      assert(done.current_total === total && done.revoked === 0, 'no duplicates', done);
      return { total, readyAtKill: mid.ready, final: done, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 5
  5: {
    title: 'Photo updated after card generation: only that card regenerates, ahead of the bulk run',
    async run(ctx) {
      const exam = await setupExam(ctx);
      const total = exam.roster.length;
      await ctx.harness.stop('admitcard-worker');
      await releaseCards(ctx, false);
      await ctx.harness.start('admitcard-worker', { budget: Math.ceil(total * 0.1) });
      await eventually('10% generated', async () => { await ctx.harness.settle(); return (await cardProgress(ctx)).ready >= Math.ceil(total * 0.05); }, ctx.waitMs, 200);
      let who: string | undefined;
      for (const x of exam.roster.slice(0, 200)) {
        await candidateLogin(ctx, x.applicationNo);
        if ((await admitStatus(ctx, x.applicationNo)).state === 'ready') { who = x.applicationNo; break; }
      }
      assert(who, 'found a candidate whose card was already generated');
      const oldVerify = (await admitStatus(ctx, who)).card.verify;
      await ctx.harness.stop('admitcard-worker');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      await ctx.api.ok('PUT', '/api/registration/applicants/me/photo', { imageBase64: png.toString('base64') }, { as: who });
      await eventually('reissue queued', async () => { await ctx.harness.settle(); return (await cardProgress(ctx)).urgent_pending === 1; }, ctx.waitMs, 200);
      const pendingBefore = (await cardProgress(ctx)).pending;
      await ctx.harness.start('admitcard-worker', { budget: 1 }); // in-process: exactly one more job; it must be the urgent one
      const st = await eventually('new card ready', async () => { await ctx.harness.settle(); const s = await admitStatus(ctx, who!); return s.state === 'ready' && s.cardVersion === 2 && s; }, ctx.waitMs, 200);
      const mid = await cardProgress(ctx);
      assert(mid.pending >= pendingBefore - 2 && mid.pending > 0, 'photo card jumped ahead: bulk run still pending', { pendingBefore, mid });
      assert(mid.revoked === 1, 'only that candidate\'s card was regenerated', mid);
      assert((await verify(ctx, oldVerify)).valid === false, 'old card invalid');
      await ctx.harness.start('admitcard-worker');
      const done = await eventually('bulk run completes', async () => { await ctx.harness.settle(); const p = await cardProgress(ctx); return p.pending === 0 && p; }, ctx.waitMs, 300);
      assert(done.ready === total && done.revoked === 1, 'one card per candidate; only one regeneration', done);
      return { candidate: who, newVersion: st.cardVersion, bulkPendingWhenUrgentDone: mid.pending, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 6
  6: {
    title: 'Thousands try to download admit cards while generation runs: they see where theirs is',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await ctx.harness.stop('admitcard-worker');
      await releaseCards(ctx, false);
      await ctx.harness.start('admitcard-worker', { budget: Math.floor(exam.roster.length / 3) });
      await ctx.harness.settle();
      const people = exam.roster.slice(0, 40);
      for (const x of people) await candidateLogin(ctx, x.applicationNo);
      // 2,000 status checks, ctx.burst in flight at a time.
      const jobs = people.flatMap((x) => Array.from({ length: 50 }, () => x.applicationNo));
      const res = await inWaves(jobs, ctx.burst, (who) => ctx.api.req('GET', '/api/results/admit-cards/me', undefined, { as: who }));
      const errors = res.filter((r) => r.status >= 500).length;
      const states: Record<string, number> = {};
      for (const r of res) states[r.body.state] = (states[r.body.state] ?? 0) + 1;
      assert(errors === 0, 'nothing falls over', { errors });
      assert(Object.keys(states).every((s) => ['ready', 'queued', 'regenerating'].includes(s)), 'every candidate sees a status', states);
      await ctx.harness.start('admitcard-worker');
      await eventually('generation finishes', async () => { await ctx.harness.settle(); return (await cardProgress(ctx)).pending === 0; }, ctx.waitMs, 300);
      const pdf = await ctx.api.req('GET', '/api/results/admit-cards/me/pdf', undefined, { as: people[0].applicationNo });
      assert(pdf.status === 200 && Buffer.isBuffer(pdf.body) && pdf.body.subarray(0, 4).toString() === '%PDF', 'PDF downloads once ready');
      return { requests: res.length, states, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 7
  7: {
    title: 'Upload breaks halfway then resumes; another hub uploads the same batch twice',
    async run(ctx) {
      const exam = await setupExam(ctx);
      const key = makeKey(ctx.rng);
      const sheets = exam.roster.slice(0, 120).map((x) => ({ sheetId: `SH${x.shift}${x.rollNo}`, rollNo: x.rollNo, shift: x.shift, answers: answersFor(ctx.rng, key) }));
      const batch = `B7-${ctx.seed}`;
      const broken = await uploadBatch(ctx.api, 'hub-HUB01', batch, sheets, { breakAfter: 50 });
      assert(broken.broken, 'connection dropped part-way');
      const mid = await ctx.api.ok('GET', `/api/scanning/hub/batches/${batch}`, undefined, { as: 'hub-HUB01' });
      assert(mid.received === 50 && mid.missing.length === 70, 'platform knows exactly what is missing (the truncated sheet was rejected)', mid);
      const resumed = await uploadBatch(ctx.api, 'hub-HUB01', batch, sheets);
      assert(!resumed.broken && resumed.sent === 70 && resumed.final.status === 'complete', 'resume sends only the missing sheets', resumed);
      const again = await uploadBatch(ctx.api, 'hub-HUB02', batch, sheets);
      assert(again.sent === 0, 'same batch id again: nothing to send');
      const dup = await uploadBatch(ctx.api, 'hub-HUB02', `${batch}-dup`, sheets);
      assert(dup.final.duplicates === sheets.length, 'same sheets in a new batch are recorded as duplicates', dup.final);
      await ctx.harness.settle();
      const st = await eventually('all sheets read once', async () => {
        await ctx.harness.settle();
        const s = await ctx.api.ok('GET', '/api/scanning/admin/scanning/status', undefined, { as: 'admin' });
        const read = s.sheets.filter((x: any) => x.status === 'read').reduce((a: number, x: any) => a + x.n, 0);
        return read === sheets.length && s;
      }, ctx.waitMs, 300);
      const total = st.sheets.reduce((a: number, x: any) => a + x.n, 0);
      assert(total === sheets.length, 'exactly one sheet record per physical sheet', st.sheets);
      const events = await ctx.api.ok('GET', '/api/audit/stats', undefined, { as: 'admin' });
      const readEvents = events.filter((e: any) => e.type === 'scanning.sheet.read').reduce((a: number, e: any) => a + e.n, 0);
      assert(readEvents === sheets.length, 'each sheet ingested exactly once', { readEvents });
      return { sheets: sheets.length, duplicateReceipts: dup.final.duplicates, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 8
  8: {
    title: 'Unreadable sheets go to human review; scoring does not wait unless it must',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await holdExam(ctx, exam);
      const faint = exam.sheets.filter(() => ctx.rng.chance(0.05)).map((s) => s.sheetId);
      for (const s of exam.sheets) if (faint.includes(s.sheetId)) s.faint = [ctx.rng.int(1, 150)];
      await uploadSheets(ctx, exam.sheets, `B8-${ctx.seed}`);
      await publishProvisionalKeys(ctx, exam);
      const st = await eventually('machine-readable sheets scored while review is pending', async () => {
        await ctx.harness.settle();
        const s = await ctx.api.ok('GET', '/api/scoring/admin/scoring/status', undefined, { as: 'admin' });
        const scoreable = s.shifts.reduce((a: number, x: any) => a + x.scoreable, 0);
        return scoreable === exam.sheets.length - faint.length && s;
      }, ctx.waitMs, 300);
      assert(st.shifts.some((x: any) => x.problems.some((p: string) => p.includes('scanning'))), 'normalisation/publication MUST wait: shift not closed while sheets are in review', st.shifts);
      let reviewed = 0;
      for (;;) {
        const { task } = await ctx.api.ok('POST', '/api/scanning/review/claim', {}, { as: 'reviewer' });
        if (!task) break;
        const intended = exam.sheets.find((s) => s.sheetId === task.sheetId)!;
        await ctx.api.ok('POST', `/api/scanning/review/tasks/${task.sheetId}`, { rollNo: intended.rollNo, answers: intended.answers }, { as: 'reviewer' });
        reviewed++;
      }
      assert(reviewed === faint.length, 'every unreadable sheet reached the review queue', { reviewed, faint: faint.length });
      await waitScanningClosed(ctx);
      return { sheets: exam.sheets.length, sentToReview: faint.length, reviewed, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 9
  9: {
    title: 'Objections filed and paid; upheld ones refunded exactly once',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await holdExam(ctx, exam);
      await uploadSheets(ctx, exam.sheets, `B9-${ctx.seed}`);
      await publishProvisionalKeys(ctx, exam);
      await ctx.harness.settle();
      // duplicate callbacks for every objection payment: refunds must still be exactly once
      await sim(ctx, 'payment', '/control', { duplicateCallbacks: 2, autoPayMs: 20 });
      const filers = exam.roster.filter((x) => x.shift === 1).slice(0, Math.min(60, exam.roster.length));
      const OPTS = ['A', 'B', 'C', 'D'];
      const filed: { appNo: string; q: number; claim: string }[] = [];
      for (const x of filers) {
        await candidateLogin(ctx, x.applicationNo);
        for (const q of [5, 17, 99, 120]) {
          const correctNew = OPTS[(OPTS.indexOf(exam.keys[1][q - 1]) + 1) % 4]; // what the final key will say for 5 and 17
          const claim = ctx.rng.chance(0.5) ? correctNew : OPTS[(OPTS.indexOf(exam.keys[1][q - 1]) + 2) % 4];
          await ctx.api.ok('POST', '/api/registration/objections', { questionNo: q, claimedAnswer: claim, reason: 'see textbook' }, { as: x.applicationNo });
          filed.push({ appNo: x.applicationNo, q, claim });
        }
      }
      await eventually('objection payments confirmed', async () => {
        await ctx.harness.settle();
        return (await ctx.api.ok('GET', '/api/registration/admin/finance/summary', undefined, { as: 'finance' })).objections_paid === filed.length;
      }, ctx.waitMs, 300);
      await advance(ctx, 3600_000 + 60_000);
      await publishFinalKeys(ctx, exam, { revise: true });
      const expectUpheld = filed.filter((f) => f.q === 99 || ((f.q === 5 || f.q === 17) && f.claim === ['A', 'B', 'C', 'D'][(['A', 'B', 'C', 'D'].indexOf(exam.keys[1][f.q - 1]) + 1) % 4])).length;
      const fin = await eventually('refunds completed', async () => {
        await ctx.harness.settle();
        const s = await ctx.api.ok('GET', '/api/registration/admin/finance/summary', undefined, { as: 'finance' });
        return s.objection_refunds === expectUpheld && s.refunds_in_flight === 0 && s;
      }, ctx.waitMs, 300);
      const ledger = await sim(ctx, 'payment', '/ledger');
      const over = ledger.payments.filter((p: any) => p.refunds > 1);
      assert(over.length === 0, 'no payment refunded twice at the gateway', over);
      await sim(ctx, 'payment', '/control', { duplicateCallbacks: 1 });
      return { objections: filed.length, upheld: expectUpheld, refunds: fin.objection_refunds, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 10
  10: {
    title: 'Revised key changes 3 answers and drops 1: re-scored, re-normalised, candidates see why',
    async run(ctx) {
      const { exam, changes } = await examToResult(ctx, { revise: true });
      const touched = new Set([...changes[1].changed, ...changes[1].dropped]);
      let explained = 0;
      for (const x of exam.roster.filter((r) => r.shift === 1 && !exam.absent.has(r.rollNo)).slice(0, 40)) {
        const r = await lookup(ctx, x.rollNo, x.dob);
        assert(r.status === 200, 'result visible', r.body);
        const w = r.body.result.whyMarksChanged;
        assert(w && w.finalKeyVersion === 2 && w.provisionalKeyVersion === 1, 'explanation cites both key versions', w);
        const qs = w.questions.map((q: any) => q.question);
        assert(qs.every((q: number) => touched.has(q)), 'only revised questions explain the change', qs);
        const delta = w.questions.reduce((a: number, q: any) => a + q.marksDelta, 0);
        assert(Math.abs(w.finalRaw - w.provisionalRaw - delta) < 1e-9, 'raw change equals the sum of explained changes', w);
        assert(r.body.result.trace.answerKeyVersion === 2 && r.body.result.trace.normalisationVersion >= 1 && r.body.result.trace.sheetId, 'mark traces to sheet, key version, normalisation version', r.body.result.trace);
        if (qs.length) explained++;
      }
      assert(explained > 0, 'some candidates had marks changed by the revision');
      return { candidatesChecked: 40, withChanges: explained, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 11
  11: {
    title: 'A scoring worker crashes halfway through re-scoring',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await holdExam(ctx, exam);
      await uploadSheets(ctx, exam.sheets, `B11-${ctx.seed}`);
      await publishProvisionalKeys(ctx, exam);
      await waitScanningClosed(ctx);
      await advance(ctx, 3600_000 + 60_000);
      await ctx.harness.stop('scoring-worker');
      await publishFinalKeys(ctx, exam, { revise: true });
      await ctx.harness.start('scoring-worker', { budget: 6 });
      await ctx.harness.settle();
      await ctx.harness.kill('scoring-worker');
      const mid = await ctx.api.ok('GET', '/api/scoring/admin/scoring/status', undefined, { as: 'admin' });
      ctx.log('scoring worker killed', mid.shifts.map((s: any) => `${s.scored}/${s.scoreable}`));
      await ctx.harness.start('scoring-worker');
      const done = await waitAllScored(ctx);
      for (const s of done.shifts) assert(s.scored === s.scoreable, 'every sheet scored exactly once against the final key', s);
      return { midway: mid.shifts.map((s: any) => `${s.scored}/${s.scoreable}`), final: done.shifts.map((s: any) => `${s.scored}/${s.scoreable}`), invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 12
  12: {
    title: 'Results live at the announced minute for everyone; lookups survive scoring being stopped',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await holdExam(ctx, exam);
      await uploadSheets(ctx, exam.sheets, `B12-${ctx.seed}`);
      await publishProvisionalKeys(ctx, exam);
      await waitScanningClosed(ctx);
      await advance(ctx, 3600_000 + 60_000);
      await publishFinalKeys(ctx, exam);
      await waitAllScored(ctx);
      const { publishAt } = await requestRevision(ctx, 'Final result');
      const someone = exam.roster.find((x) => !exam.absent.has(x.rollNo))!;
      const early = await lookup(ctx, someone.rollNo, someone.dob);
      assert(early.status === 404, 'nobody sees a result before the minute', early.body);
      for (const svc of ['scoring', 'scoring-worker', 'allocation', 'registration', 'scanning']) await ctx.harness.stop(svc);
      const now = await serverNow(ctx);
      await advance(ctx, new Date(publishAt).getTime() - now - 2000);
      assert((await lookup(ctx, someone.rollNo, someone.dob)).status === 404, 'still hidden 2 s before the minute');
      await advance(ctx, 2000);
      const people = exam.roster.filter((x) => !exam.absent.has(x.rollNo)).slice(0, 100);
      const t0 = Date.now();
      const res = await inWaves(people.flatMap((x) => Array.from({ length: 5 }, () => x)), ctx.burst, (x) => lookup(ctx, x.rollNo, x.dob));
      const ms = Date.now() - t0;
      assert(res.every((r) => r.status === 200), 'every lookup answered at the minute with scoring stopped', res.filter((r) => r.status !== 200).slice(0, 3).map((r) => r.body));
      assert(new Set(res.map((r) => r.body.revision)).size === 1, 'everyone sees the same revision');
      const wrongDob = await lookup(ctx, someone.rollNo, '1900-01-01');
      assert(wrongDob.status === 404, 'wrong date of birth reveals nothing');
      for (const svc of ['scoring', 'scoring-worker', 'allocation', 'registration', 'scanning']) await ctx.harness.start(svc);
      return { lookups: res.length, ms, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 13
  13: {
    title: 'Result SMS through a 100/s vendor dropping 2%: unreached found and reached on WhatsApp, no duplicates',
    async run(ctx) {
      await sim(ctx, 'sms', '/control', { dropRate: 0.02, ratePerSecond: 100 });
      const { exam } = await examToResult(ctx);
      const phones = new Set(exam.roster.map((x) => exam.applicants.find((a) => a.applicationNo === x.applicationNo)!.phone));
      await eventually('SMS handed to vendor', async () => {
        await ctx.harness.settle();
        const s = await sim(ctx, 'sms', '/stats');
        return s.accepted >= phones.size;
      }, ctx.waitMs, 500);
      await advance(ctx, 11 * 60_000); // past the SMS receipt window: silent drops are now detectable
      const [sms, wa] = await eventually('every candidate reached on at least one channel', async () => {
        await ctx.harness.settle();
        const s = await sim(ctx, 'sms', '/recipients');
        const w = await sim(ctx, 'whatsapp', '/recipients');
        return [...phones].every((ph) => (s[ph] ?? 0) + (w[ph] ?? 0) >= 1) && [s, w];
      }, ctx.waitMs, 500);
      const smsStats = await sim(ctx, 'sms', '/stats');
      for (const ph of phones) assert((sms[ph] ?? 0) <= 1 && (wa[ph] ?? 0) <= 1, 'nobody gets a duplicate on a channel', { ph });
      assert(smsStats.duplicateDeliveries === 0, 'vendor saw no duplicate deliveries', smsStats);
      return { candidates: phones.size, smsDropped: smsStats.dropped, rateLimited: smsStats.rateLimited, reachedOnWhatsapp: Object.keys(wa).length, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 14
  14: {
    title: 'Wrong normalisation found after publication: corrected revision, ranks change, every department told (one is down for a day)',
    async run(ctx) {
      await sim(ctx, 'department', '/control', { down: ['DEPT01'] });
      const { exam } = await examToResult(ctx, { override: { 2: { mean: 20, sd: 9 } } });
      const st = await ctx.api.ok('GET', '/api/scoring/admin/scoring/status', undefined, { as: 'admin' });
      const second = await requestRevision(ctx, 'Shift 2 normalisation used a wrong mean/SD; recomputed from the scored sheets');
      await goLive(ctx, second.publishAt);
      await ctx.harness.settle();
      const s2 = exam.roster.find((x) => x.shift === 2 && !exam.absent.has(x.rollNo))!;
      const r = await lookup(ctx, s2.rollNo, s2.dob);
      assert(r.status === 200 && r.body.revision === 2, 'candidate sees revision 2', r.body);
      assert(r.body.history.length === 2 && r.body.history[1].reason.includes('Shift 2'), 'candidate sees each revision and its reason', r.body.history);
      assert(r.body.result.previous?.revision === 1, 'and the previous figures', r.body.result.previous);
      await eventually('departments up are notified of both revisions', async () => {
        await ctx.harness.settle();
        const got = await sim(ctx, 'department', '/received/DEPT02');
        return got.some((x: any) => x.revision === 2);
      }, ctx.waitMs, 300);
      assert((await sim(ctx, 'department', '/received/DEPT01')).length === 0, 'DEPT01 is down, nothing delivered yet');
      await advance(ctx, 24 * 3600_000);
      await sim(ctx, 'department', '/control', { down: [] });
      await advance(ctx, 3600_000);
      const got = await eventually('DEPT01 catches up after a day, in order', async () => {
        await ctx.harness.settle();
        const g = await sim(ctx, 'department', '/received/DEPT01');
        return g.length >= 2 && g;
      }, ctx.waitMs, 300);
      assert(got[0].seq < got[1].seq && got[0].revision === 1 && got[1].revision === 2, 'delivered in order', got);
      const rec = await sim(ctx, 'department', '/received');
      assert(rec.badSignatures === 0, 'all signatures verified by the department');
      return { firstNormalisation: st.normalisations?.[0]?.params?.shifts?.['2'], dept01: got.map((x: any) => `seq${x.seq}:rev${x.revision}`), invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 15
  15: {
    title: 'Attendance arrives hours late and out of order; a sheet of an absent candidate is flagged, not scored',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await holdExam(ctx, exam, { absentRate: 0, postAttendance: false });
      const [a, b] = exam.sheets.slice(0, 2);
      const centreOf = (roll: string) => exam.roster.find((x) => x.rollNo === roll)!;
      // Sheets arrive first (attendance not yet received)
      await uploadSheets(ctx, exam.sheets, `B15-${ctx.seed}`);
      await ctx.harness.settle();
      await advance(ctx, 3 * 3600_000); // the centre was offline for hours
      const ca = centreOf(a.rollNo!), cb = centreOf(b.rollNo!);
      // Out of order: the later correction (absent, 11:05) arrives before the earlier record (present, 10:00).
      await ctx.api.ok('POST', '/api/scanning/attendance', { centreId: ca.centreId, shift: ca.shift, records: [{ rollNo: a.rollNo, present: false, recordedAt: '2026-12-19T11:05:00Z' }] }, { as: 'admin' });
      await ctx.api.ok('POST', '/api/scanning/attendance', { centreId: cb.centreId, shift: cb.shift, records: [{ rollNo: b.rollNo, present: false, recordedAt: '2026-12-19T10:00:00Z' }] }, { as: 'admin' });
      exam.absent = new Set([a.rollNo!, b.rollNo!]);
      await postAttendance(ctx, exam); // the bulk records (10:00, present for a and b too, older or equal) arrive last
      await ctx.harness.settle();
      const s = await ctx.api.ok('GET', '/api/scanning/admin/scanning/status', undefined, { as: 'admin' });
      const absentFlags = s.sheets.find((x: any) => x.status === 'flagged' && x.flag_reason === 'absent')?.n ?? 0;
      assert(absentFlags === 2, 'both sheets flagged absent, whatever the arrival order', s.sheets);
      await publishProvisionalKeys(ctx, exam);
      const st = await waitScanningClosed(ctx);
      const scoreable = st.shifts.reduce((x: number, y: any) => x + y.scoreable, 0);
      assert(scoreable === exam.sheets.length - 2, 'flagged sheets are not scored', { scoreable, sheets: exam.sheets.length });
      const alerts = await ctx.api.ok('GET', '/api/notification/admin/alerts', undefined, { as: 'admin' });
      assert(alerts.some((x: any) => x.code === 'sheet.absent-candidate' || x.code === 'sheet.absent'), 'someone is told', alerts.slice(0, 3));
      return { flaggedAbsent: absentFlags, scoreable, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 16
  16: {
    title: 'A corrupt sheet image does not block anything behind it, and someone is told',
    async run(ctx) {
      const exam = await setupExam(ctx);
      const key = makeKey(ctx.rng);
      const sheets = exam.roster.slice(0, 60).map((x, i) => ({ sheetId: `SH${x.shift}${x.rollNo}`, rollNo: x.rollNo, shift: x.shift, answers: answersFor(ctx.rng, key), corrupt: i === 7 || i === 31 }));
      await uploadSheets(ctx, sheets, `B16-${ctx.seed}`);
      const st = await eventually('all others read', async () => {
        await ctx.harness.settle();
        const s = await ctx.api.ok('GET', '/api/scanning/admin/scanning/status', undefined, { as: 'admin' });
        const read = s.sheets.find((x: any) => x.status === 'read')?.n ?? 0;
        return read === 58 && s;
      }, ctx.waitMs, 300);
      const corrupt = st.sheets.find((x: any) => x.status === 'corrupt')?.n ?? 0;
      assert(corrupt === 2, 'corrupt sheets parked, not retried forever', st.sheets);
      const alerts = await ctx.api.ok('GET', '/api/notification/admin/alerts', undefined, { as: 'admin' });
      assert(alerts.filter((x: any) => x.code === 'sheet.corrupt').length === 2, 'an alert for each corrupt sheet', alerts.slice(0, 5));
      return { read: 58, corrupt, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 17
  17: {
    title: 'SheetScored changes shape: old (v1) and new (v2) producers run side by side, nothing breaks',
    async run(ctx) {
      const exam = await setupExam(ctx);
      await holdExam(ctx, exam);
      await uploadSheets(ctx, exam.sheets, `B17-${ctx.seed}`);
      await ctx.harness.settle();
      // An old scoring worker (emits v1) runs next to the current one (emits v2).
      await ctx.harness.start('scoring-worker-v1');
      await publishProvisionalKeys(ctx, exam);
      await waitScanningClosed(ctx);
      await ctx.harness.stop('scoring-worker-v1');
      const stats = await ctx.api.ok('GET', '/api/audit/stats', undefined, { as: 'admin' });
      const byV = Object.fromEntries(stats.filter((s: any) => s.type === 'scoring.sheet.scored').map((s: any) => [`v${s.version}`, s.n]));
      assert(byV.v1 > 0 && byV.v2 > 0, 'both versions were on the wire', byV);
      let checked = 0;
      for (const x of exam.roster.filter((r) => !exam.absent.has(r.rollNo)).slice(0, 30)) {
        await candidateLogin(ctx, x.applicationNo);
        const p = await ctx.api.ok('GET', '/api/results/provisional/me', undefined, { as: x.applicationNo });
        assert(p.length === 1 && typeof p[0].raw === 'number' && typeof p[0].dropped === 'number', 'read model understood both shapes', p);
        checked++;
      }
      return { events: byV, candidatesChecked: checked, invariants: await invariants(ctx) };
    },
  },

  // ------------------------------------------------------------------------------------------------ 18
  18: {
    title: 'The merit list is deleted and rebuilt from history; it matches the published one exactly',
    async run(ctx) {
      const { revision } = await examToResult(ctx);
      const before = await ctx.api.ok('GET', `/api/scoring/admin/results/revisions/${revision}/merit?limit=5000`, undefined, { as: 'admin' });
      assert(before.matches, 'published merit list matches its sealed hash', before);
      const del = await ctx.api.ok('DELETE', `/api/scoring/admin/results/revisions/${revision}/merit`, undefined, { as: 'admin' });
      const gone = await ctx.api.ok('GET', `/api/scoring/admin/results/revisions/${revision}/merit`, undefined, { as: 'admin' });
      assert(gone.count === 0, 'merit list deleted');
      const rebuilt = await ctx.api.ok('POST', `/api/scoring/admin/results/revisions/${revision}/rebuild`, {}, { as: 'admin' });
      const after = await ctx.api.ok('GET', `/api/scoring/admin/results/revisions/${revision}/merit?limit=5000`, undefined, { as: 'admin' });
      assert(after.matches && after.currentHash === before.currentHash, 'rebuilt list matches the published one exactly', { before: before.currentHash, after: after.currentHash });
      assert(JSON.stringify(after.rows) === JSON.stringify(before.rows), 'row for row');
      // The read model is disposable too: drop and replay it from the event archive.
      const someone = before.rows[0];
      const rm = await ctx.api.ok('POST', '/api/results/admin/read-model/rebuild', {}, { as: 'admin' });
      assert(rm.replayed > 0, 'read model replayed from history');
      return { deleted: del.deleted, rebuilt: rebuilt.rows, meritHash: after.currentHash, topRank: someone?.rank, readModelEventsReplayed: rm.replayed, invariants: await invariants(ctx) };
    },
  },
};
