import type { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps, InvariantResult, ServiceModule } from '../../shared/module.js';
import type { Db } from '../../shared/db.js';
import { EV } from '../../shared/events.js';
import { HttpError } from '../../shared/http.js';
import { requireRole } from '../../shared/auth.js';
import { canonical } from '../../shared/hash.js';
import { log } from '../../shared/log.js';
import { scoreableFingerprint } from '../scanning/fingerprint.js';
import { stats, combine, normalise, meritOrder, meritHash, selectCandidates, explainChange, type NormParams } from './engine.js';
import { keysOf, finalKeyOf, provisionalKeyOf } from './service.js';

export const STAGE_CHUNK = 1000;
/** Seal at least this long before the announced minute so every read-model replica holds the rows in time. */
export const SEAL_MARGIN_MS = 30_000;

/**
 * Publication saga, run by the scoring service:
 *   revised key -> re-scoring jobs -> (all scored + scanning closed) -> normalisation version
 *   -> merit + selection -> staged rows to the read model -> sealed revision -> live at the minute.
 * Failure answers:
 *   - a scoring worker dies: its batch rolls back and is redelivered; the gate waits.
 *   - the gate is not met SEAL_MARGIN_MS before the minute: the revision is BLOCKED, an alert is raised,
 *     nothing is published (a late result is better than a wrong one); the board requests a new minute.
 *   - the read model is down: it catches up from the broker / the archive; a revision only becomes visible
 *     on a replica once that replica holds every row of it (all-or-nothing, for everyone at once).
 */
export function publicationModule(d: Deps, r: Router) {
  const { db, clock, emit } = d;
  const nowIso = () => clock.now().toISOString();

  /**
   * Invariant 6 gate for one shift:
   *  - a final key exists,
   *  - scanning closed the shift AND our scoreable set has the same fingerprint (caught up),
   *  - every scoreable sheet has a score against that final key.
   */
  async function shiftGate(tx: Db, shift: number) {
    const fin = finalKeyOf(await keysOf(tx, shift));
    const sheets = await tx.query(`SELECT sheet_id, answers FROM sheets WHERE shift=$1 AND scoreable`, [shift]);
    const [closure] = await tx.query(`SELECT * FROM scan_closures WHERE shift=$1`, [shift]);
    const fp = scoreableFingerprint(sheets.map((s: any) => ({ sheetId: s.sheet_id, answers: s.answers })));
    const [scored] = fin
      ? await tx.query(`SELECT count(*)::int n FROM sheet_scores sc JOIN sheets s ON s.sheet_id=sc.sheet_id AND s.scoreable WHERE sc.key_id=$1`, [fin.id])
      : [{ n: 0 }];
    const problems: string[] = [];
    if (!fin) problems.push('no final key');
    if (!closure) problems.push('scanning not closed');
    else if (closure.fingerprint !== fp) problems.push(`waiting for scanning events (have ${sheets.length}, scanning closed with ${closure.scoreable})`);
    if (fin && scored.n !== sheets.length) problems.push(`scored ${scored.n}/${sheets.length} against final key v${fin.version}`);
    return { shift, ready: problems.length === 0, problems, finalKey: fin ? { id: fin.id as string, version: fin.version as number } : null, scoreable: sheets.length, scored: scored.n };
  }

  async function activeShifts(tx: Db): Promise<number[]> {
    return (await tx.query(`SELECT DISTINCT shift FROM candidates WHERE shift IS NOT NULL ORDER BY shift`)).map((x: any) => x.shift);
  }

  r.get('/admin/scoring/status', requireRole('admin', 'controller', 'expert'), async (_req, res) => {
    const shifts = await activeShifts(db);
    res.json({
      shifts: await Promise.all(shifts.map((s) => shiftGate(db, s))),
      revisions: await db.query(`SELECT number, status, publish_at, reason, merit_hash, ranked, total, blocked_reason, sealed_at FROM result_revisions ORDER BY number`),
      normalisations: await db.query(`SELECT number, params, computed, reason, created_at FROM normalisations ORDER BY number`),
    });
  });

  /**
   * Request a result revision to go live at `publishAt` (a whole minute).
   * Revision 1 is the first result; later ones are corrections and must say why.
   * `normalisationOverride` pins a shift's parameters with the reason recorded;
   * it exists to reproduce scenario 14 (a wrong normalisation) and correct it.
   */
  r.post('/admin/results/revisions', requireRole('admin'), async (req, res) => {
    const body = z.object({
      publishAt: z.string().datetime(),
      reason: z.string().min(3),
      normalisationOverride: z.record(z.string(), z.object({ mean: z.number(), sd: z.number().positive() })).optional(),
    }).parse(req.body);
    const publishAt = new Date(body.publishAt);
    if (publishAt.getUTCSeconds() !== 0 || publishAt.getUTCMilliseconds() !== 0) throw new HttpError(400, 'publishAt must be on a whole minute');
    if (publishAt.getTime() - SEAL_MARGIN_MS <= clock.now().getTime()) throw new HttpError(400, 'publishAt must be at least 30 s in the future');
    const out = await db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(9200)`);
      const open = await tx.query(`SELECT number FROM result_revisions WHERE status='requested'`);
      if (open.length) throw new HttpError(409, `revision ${open[0].number} is still pending`);
      const [{ n }] = await tx.query(`SELECT coalesce(max(number),0)+1 AS n FROM result_revisions WHERE status IN ('sealed')`);
      // Blocked requests are not revisions; the number is only taken by a sealed one. Reuse it.
      await tx.query(`DELETE FROM result_revisions WHERE number=$1 AND status='blocked'`, [n]);
      await tx.query(`INSERT INTO result_revisions (number, status, publish_at, reason, normalisation_override, created_at) VALUES ($1,'requested',$2,$3,$4,$5)`,
        [n, publishAt.toISOString(), body.reason, body.normalisationOverride ? JSON.stringify(body.normalisationOverride) : null, nowIso()]);
      return { revision: n, status: 'requested', publishAt: publishAt.toISOString() };
    });
    res.status(202).json(out);
  });

  /** Saga driver: seal a requested revision when the gate passes; block it if the deadline arrives first. */
  async function drivePublication() {
    const [rev] = await db.query(`SELECT * FROM result_revisions WHERE status='requested' ORDER BY number LIMIT 1`);
    if (!rev) return;
    await db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(9200)`);
      const [cur] = await tx.query(`SELECT * FROM result_revisions WHERE number=$1 FOR UPDATE`, [rev.number]);
      if (cur.status !== 'requested') return;
      const shifts = await activeShifts(tx);
      const gates = await Promise.all(shifts.map((s) => shiftGate(tx, s)));
      const blocked = gates.filter((g) => !g.ready);
      const deadline = new Date(cur.publish_at).getTime() - SEAL_MARGIN_MS;
      if (blocked.length || !shifts.length) {
        if (clock.now().getTime() >= deadline) {
          const why = blocked.map((g) => `shift ${g.shift}: ${g.problems.join(', ')}`).join('; ') || 'no candidates';
          await tx.query(`UPDATE result_revisions SET status='blocked', blocked_reason=$2 WHERE number=$1`, [cur.number, why]);
          await emit.emit(tx, EV.OpsAlert, 1, `revision-${cur.number}`, {
            code: 'results.blocked', severity: 'critical', source: 'scoring', ref: String(cur.number),
            message: `Revision ${cur.number} NOT published at ${new Date(cur.publish_at).toISOString()}: ${why}. Request a new minute once ready.`,
          });
        }
        return;
      }
      if (clock.now().getTime() >= deadline) {
        await tx.query(`UPDATE result_revisions SET status='blocked', blocked_reason='gate passed too late to seal before the minute' WHERE number=$1`, [cur.number]);
        return;
      }
      await stage(tx, cur, gates.map((g) => g.finalKey!), shifts);
    });
  }

  async function ensureNormalisation(tx: Db, keyIds: Record<string, string>, override: Record<string, { mean: number; sd: number }> | null, reason: string) {
    const parts: Record<string, ReturnType<typeof stats>> = {};
    for (const [shift, keyId] of Object.entries(keyIds)) {
      const q = (await tx.query(`SELECT sc.quarters FROM sheet_scores sc JOIN sheets s ON s.sheet_id=sc.sheet_id AND s.scoreable WHERE sc.key_id=$1`, [keyId])).map((x: any) => x.quarters);
      parts[shift] = stats(q);
    }
    const overall = combine(Object.values(parts));
    const computed: NormParams = {
      shifts: Object.fromEntries(Object.entries(parts).map(([s, st]) => [s, { mean: st.mean, sd: st.sd, n: st.n }])),
      overall: { mean: overall.mean, sd: overall.sd, n: overall.n },
    };
    const params: NormParams = JSON.parse(JSON.stringify(computed));
    for (const [s, o] of Object.entries(override ?? {})) params.shifts[s] = { ...params.shifts[s], ...o };
    const existing = await tx.query(`SELECT * FROM normalisations ORDER BY number`);
    const same = existing.find((n: any) => canonical(n.params) === canonical(params) && canonical(n.key_ids) === canonical(keyIds));
    if (same) return { id: same.id as string, number: same.number as number, params: same.params as NormParams };
    const row = { id: randomUUID(), number: existing.length + 1 };
    await tx.query(`INSERT INTO normalisations (id, number, key_ids, params, computed, reason, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [row.id, row.number, JSON.stringify(keyIds), JSON.stringify(params), JSON.stringify(computed), reason, nowIso()]);
    await emit.emit(tx, EV.NormalisationComputed, 1, row.id, { normalisationId: row.id, number: row.number, keyIds, params, computed, reason });
    return { id: row.id, number: row.number, params };
  }

  /** Compute and seal one revision: normalisation, merit, selection, explanations; stage rows for the read model. */
  async function stage(tx: Db, rev: any, finals: { id: string; version: number }[], shifts: number[]) {
    const keyIds: Record<string, string> = Object.fromEntries(shifts.map((s, i) => [String(s), finals[i].id]));
    const norm = await ensureNormalisation(tx, keyIds, rev.normalisation_override, rev.number === 1 ? 'initial result' : rev.reason);
    const rows = await computeRows(tx, norm, keyIds);
    const ranked = rows.filter((x) => x.status === 'ranked');
    const hash = meritHash(ranked.map((x) => ({ applicantId: x.applicantId, rank: x.rank!, normalised: x.normalised!, selectedDept: x.selectedDept })));
    await insertResults(tx, rev.number, rows, norm.id);
    await tx.query(`UPDATE result_revisions SET status='sealed', normalisation_id=$2, key_ids=$3, merit_hash=$4, ranked=$5, total=$6, sealed_at=$7 WHERE number=$1`,
      [rev.number, norm.id, JSON.stringify(keyIds), hash, ranked.length, rows.length, nowIso()]);

    // Previous revision: every candidate and department sees what changed and why (invariant 7).
    const prevRev = rev.number > 1 ? rev.number - 1 : null;
    const prev = new Map<string, any>();
    if (prevRev) for (const p of await tx.query(`SELECT applicant_id, normalised, rank, selected_dept, status FROM results WHERE revision=$1`, [prevRev])) prev.set(p.applicant_id, p);
    const expl = await explanations(tx, shifts, keyIds);
    const keyVersions = Object.fromEntries(shifts.map((s, i) => [String(s), finals[i].version]));

    for (let i = 0; i < rows.length; i += STAGE_CHUNK) {
      const chunk = rows.slice(i, i + STAGE_CHUNK).map((x) => {
        const p = prev.get(x.applicantId);
        const { deptPrefs, dob, name, ...rest } = x;
        return {
          ...rest, revision: rev.number, keyVersion: keyVersions[String(x.shift)], normalisationNumber: norm.number,
          explanation: expl.get(x.applicantId) ?? null,
          previous: p ? { revision: prevRev, normalised: p.normalised === null ? null : Number(p.normalised), rank: p.rank, selectedDept: p.selected_dept, status: p.status } : null,
        };
      });
      await emit.emit(tx, EV.ResultBatchStaged, 1, `${rev.number}:${i / STAGE_CHUNK}`, { revision: rev.number, chunk: i / STAGE_CHUNK, rows: chunk });
    }
    await emit.emit(tx, EV.ResultRevisionSealed, 1, String(rev.number), {
      revision: rev.number, publishAt: new Date(rev.publish_at).toISOString(), reason: rev.reason, previousRevision: prevRev,
      total: rows.length, ranked: ranked.length, chunks: Math.ceil(rows.length / STAGE_CHUNK), meritHash: hash,
      normalisationNumber: norm.number, normalisationParams: norm.params, keyVersions,
    });

    // Departments: each one whose list changed (every one, on the first revision).
    const byId = new Map(rows.map((x) => [x.applicantId, x]));
    for (const dpt of await tx.query(`SELECT * FROM departments ORDER BY id`)) {
      const mine = ranked.filter((x) => x.selectedDept === dpt.id);
      const before = new Set([...prev.entries()].filter(([, p]) => p.selected_dept === dpt.id).map(([id]) => id));
      const after = new Set(mine.map((x) => x.applicantId));
      const added = [...after].filter((x) => !before.has(x));
      const removed = [...before].filter((x) => !after.has(x));
      const rankChanges = prevRev ? mine.filter((x) => prev.get(x.applicantId)?.rank !== x.rank).length : 0;
      if (prevRev && !added.length && !removed.length && !rankChanges) continue;
      await emit.emit(tx, EV.SelectionPublished, 1, `${dpt.id}:${rev.number}`, {
        departmentId: dpt.id, revision: rev.number, previousRevision: prevRev, publishAt: new Date(rev.publish_at).toISOString(), reason: rev.reason,
        vacancies: dpt.vacancies,
        selected: mine.map((x) => ({ rank: x.rank, rollNo: x.rollNo, applicationNo: x.applicationNo, name: x.name, normalised: x.normalised })),
        added: added.map((id) => byId.get(id)?.rollNo), removed: removed.map((id) => byId.get(id)?.rollNo), rankChanges,
      });
    }
    log.info({ revision: rev.number, total: rows.length, ranked: ranked.length, hash }, 'result revision sealed');
  }

  async function computeRows(tx: Db, norm: { id: string; params: NormParams }, keyIds: Record<string, string>) {
    const cands = await tx.query(`SELECT applicant_id, application_no, name, dob::text AS dob, dept_prefs, roll_no, shift FROM candidates WHERE roll_no IS NOT NULL`);
    const scoreRows = await tx.query(
      `SELECT s.sheet_id, s.applicant_id, sc.key_id, sc.quarters, sc.correct, sc.wrong, sc.blank, sc.dropped
         FROM sheets s JOIN sheet_scores sc ON sc.sheet_id = s.sheet_id WHERE s.scoreable AND sc.key_id = ANY($1::uuid[])`, [Object.values(keyIds)]);
    const scoreOf = new Map<string, any>(scoreRows.map((x: any) => [x.applicant_id, x]));
    const flagged = new Map<string, string>((await tx.query(`SELECT applicant_id, flag_reason FROM sheets WHERE NOT scoreable AND applicant_id IS NOT NULL`)).map((x: any) => [x.applicant_id, x.flag_reason]));
    const out = cands.map((c: any) => {
      const sc = scoreOf.get(c.applicant_id);
      const base = { applicantId: c.applicant_id as string, rollNo: c.roll_no as string, applicationNo: c.application_no as string, name: c.name as string, shift: c.shift as number, dob: c.dob as string, deptPrefs: c.dept_prefs as string[] };
      if (!sc) {
        return { ...base, status: flagged.has(c.applicant_id) ? 'not_scored' : 'absent', flagReason: flagged.get(c.applicant_id) ?? null, sheetId: null, keyId: null,
          quarters: null, correct: null, wrong: null, blank: null, dropped: null, normalised: null as number | null, rank: null as number | null, selectedDept: null as string | null };
      }
      return { ...base, status: 'ranked', flagReason: null, sheetId: sc.sheet_id as string, keyId: sc.key_id as string, quarters: sc.quarters as number,
        correct: sc.correct as number, wrong: sc.wrong as number, blank: sc.blank as number, dropped: sc.dropped as number,
        normalised: normalise(sc.quarters, c.shift, norm.params) as number | null, rank: null as number | null, selectedDept: null as string | null };
    });
    const byId = new Map(out.map((x) => [x.applicantId, x]));
    const ranked = meritOrder(out.filter((x) => x.status === 'ranked').map((x) => ({ applicantId: x.applicantId, normalised: x.normalised!, wrong: x.wrong!, dob: x.dob, applicationNo: x.applicationNo })));
    ranked.forEach((m, i) => { byId.get(m.applicantId)!.rank = i + 1; });
    const vac = Object.fromEntries((await tx.query(`SELECT id, vacancies FROM departments`)).map((x: any) => [x.id, x.vacancies]));
    for (const [id, dept] of selectCandidates(ranked.map((m) => ({ applicantId: m.applicantId, deptPrefs: byId.get(m.applicantId)!.deptPrefs })), vac)) {
      byId.get(id)!.selectedDept = dept;
    }
    return out.sort((a, b) => (a.rank ?? 1e12) - (b.rank ?? 1e12) || (a.rollNo < b.rollNo ? -1 : 1));
  }

  async function insertResults(tx: Db, revision: number, rows: any[], normId: string) {
    for (let i = 0; i < rows.length; i += 5000) {
      const c = rows.slice(i, i + 5000);
      await tx.query(
        `INSERT INTO results (revision, applicant_id, roll_no, shift, status, sheet_id, key_id, normalisation_id, quarters, correct, wrong, blank, dropped, normalised, rank, selected_dept)
         SELECT $1, t.a, t.r, t.s, t.st, t.sh, t.k, CASE WHEN t.st='ranked' THEN $2::uuid END, t.q, t.c, t.w, t.b, t.d, t.n, t.rk, t.dep
           FROM unnest($3::uuid[], $4::text[], $5::int[], $6::text[], $7::text[], $8::uuid[], $9::int[], $10::int[], $11::int[], $12::int[], $13::int[], $14::numeric[], $15::int[], $16::text[])
                AS t(a, r, s, st, sh, k, q, c, w, b, d, n, rk, dep)`,
        [revision, normId, c.map((x) => x.applicantId), c.map((x) => x.rollNo), c.map((x) => x.shift), c.map((x) => x.status), c.map((x) => x.sheetId), c.map((x) => x.keyId),
          c.map((x) => x.quarters), c.map((x) => x.correct), c.map((x) => x.wrong), c.map((x) => x.blank), c.map((x) => x.dropped),
          c.map((x) => (x.normalised === null || x.normalised === undefined ? null : Number(x.normalised).toFixed(2))), c.map((x) => x.rank), c.map((x) => x.selectedDept)]);
    }
  }

  /** Per candidate: which questions changed between the provisional-key score and the final-key score, and why. */
  async function explanations(tx: Db, shifts: number[], keyIds: Record<string, string>) {
    const out = new Map<string, any>();
    for (const shift of shifts) {
      const prov = provisionalKeyOf(await keysOf(tx, shift));
      const [fin] = await tx.query(`SELECT * FROM answer_keys WHERE id=$1`, [keyIds[String(shift)]]);
      if (!prov) continue;
      const rows = await tx.query(
        `SELECT s.applicant_id, s.answers, p.outcomes AS po, p.quarters AS pq, f.outcomes AS fo, f.quarters AS fq
           FROM sheets s JOIN sheet_scores p ON p.sheet_id=s.sheet_id AND p.key_id=$1 JOIN sheet_scores f ON f.sheet_id=s.sheet_id AND f.key_id=$2
          WHERE s.scoreable`, [prov.id, fin.id]);
      for (const x of rows) {
        out.set(x.applicant_id, {
          provisionalKeyVersion: prov.version, finalKeyVersion: fin.version, provisionalRaw: x.pq / 4, finalRaw: x.fq / 4,
          questions: x.po === x.fo ? [] : explainChange(x.answers, prov.questions, fin.questions, x.po, x.fo),
        });
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ merit list: delete & rebuild (scenario 18)
  r.delete('/admin/results/revisions/:n/merit', requireRole('admin'), async (req, res) => {
    const rows = await db.query(`DELETE FROM results WHERE revision=$1 RETURNING applicant_id`, [Number(req.params.n)]);
    res.json({ deleted: rows.length });
  });

  /**
   * Rebuild a revision's merit list from this service's own history (the
   * ResultBatchStaged events it published, kept in its outbox), then prove it
   * by recomputing the merit hash and comparing with the sealed, announced one.
   */
  r.post('/admin/results/revisions/:n/rebuild', requireRole('admin'), async (req, res) => {
    const n = Number(req.params.n);
    const out = await db.tx(async (tx) => {
      const [rev] = await tx.query(`SELECT * FROM result_revisions WHERE number=$1`, [n]);
      if (!rev || rev.status !== 'sealed') throw new HttpError(404, 'no sealed revision');
      const events = await tx.query(`SELECT payload FROM outbox WHERE type=$1 AND (payload->>'revision')::int = $2 ORDER BY (payload->>'chunk')::int`, [EV.ResultBatchStaged, n]);
      const rows = events.flatMap((e: any) => e.payload.rows);
      const ranked = rows.filter((x: any) => x.status === 'ranked').sort((a: any, b: any) => a.rank - b.rank);
      const hash = meritHash(ranked.map((x: any) => ({ applicantId: x.applicantId, rank: x.rank, normalised: x.normalised, selectedDept: x.selectedDept })));
      if (hash !== rev.merit_hash || rows.length !== rev.total) throw new HttpError(409, 'rebuilt list does not match the sealed merit hash', { expected: rev.merit_hash, got: hash });
      await tx.query(`DELETE FROM results WHERE revision=$1`, [n]);
      await insertResults(tx, n, rows, rev.normalisation_id);
      return { revision: n, rows: rows.length, ranked: ranked.length, meritHash: hash, matchesPublished: true };
    });
    res.json(out);
  });

  r.get('/admin/results/revisions/:n/merit', requireRole('admin', 'controller'), async (req, res) => {
    const n = Number(req.params.n);
    const limit = Math.min(Number(req.query.limit ?? 100), 5000);
    const all = await db.query(`SELECT applicant_id, roll_no, shift, rank, normalised, wrong, selected_dept FROM results WHERE revision=$1 AND status='ranked' ORDER BY rank`, [n]);
    const [h] = await db.query(`SELECT merit_hash FROM result_revisions WHERE number=$1`, [n]);
    const current = meritHash(all.map((x: any) => ({ applicantId: x.applicant_id, rank: x.rank, normalised: Number(x.normalised), selectedDept: x.selected_dept })));
    res.json({ revision: n, sealedHash: h?.merit_hash ?? null, currentHash: current, matches: all.length > 0 && current === h?.merit_hash, count: all.length,
      rows: all.slice(0, limit).map(({ applicant_id, ...x }: any) => x) });
  });

  const sweepers: ServiceModule['sweepers'] = [{ name: 'publication-driver', everyMs: 2000, run: drivePublication }];

  const invariants = async (): Promise<InvariantResult[]> => {
    const missingTrace = await db.query(`
      SELECT r.revision, r.applicant_id FROM results r LEFT JOIN sheet_scores sc ON sc.sheet_id=r.sheet_id AND sc.key_id=r.key_id
       WHERE r.status='ranked' AND (r.sheet_id IS NULL OR r.key_id IS NULL OR r.normalisation_id IS NULL OR sc.sheet_id IS NULL OR sc.quarters <> r.quarters) LIMIT 5`);
    const notFinal = await db.query(`SELECT r.revision, r.applicant_id FROM results r JOIN answer_keys k ON k.id=r.key_id WHERE k.stage <> 'final' LIMIT 5`);
    const lateSeal = await db.query(`SELECT number FROM result_revisions WHERE status='sealed' AND sealed_at >= publish_at`);
    const sealed = await db.query(`SELECT number, reason FROM result_revisions WHERE status='sealed' ORDER BY number`);
    const numbered = sealed.every((x: any, i: number) => x.number === i + 1 && x.reason);
    return [
      { name: 'I5.marks-traceable', ok: missingTrace.length === 0, detail: missingTrace },
      { name: 'I6.only-final-keys-and-sealed-before-minute', ok: notFinal.length === 0 && lateSeal.length === 0, detail: { notFinal, lateSeal } },
      { name: 'I7.revisions-numbered-with-reason', ok: numbered, detail: sealed },
    ];
  };

  return { sweepers, invariants, drivePublication };
}
