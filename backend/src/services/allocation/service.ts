import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps, ServiceModule, InvariantResult } from '../../shared/module.js';
import type { Db } from '../../shared/db.js';
import { EV, type Envelope } from '../../shared/events.js';
import { once } from '../../shared/inbox.js';
import { JOBS, PRIORITY } from '../../shared/queues.js';
import { HttpError } from '../../shared/http.js';
import { requireRole } from '../../shared/auth.js';
import { log } from '../../shared/log.js';
import { allocate, ALGORITHM_VERSION, hashOutput, needsAccess, pickUnit, place, type Unit, type AllocCandidate, type AllocCentre } from './algorithm.js';
import { renderAdmitCard } from './pdf.js';

export const SHIFT_TIMES: Record<number, string> = {
  1: '19 Dec 2026, 09:30–12:00', 2: '19 Dec 2026, 14:30–17:00', 3: '20 Dec 2026, 09:30–12:00',
};
const ALLOC_LOCK = 4242; // serialises everything that moves seats

export interface AllocationConfig { publicUrl: string }

const centreInput = z.object({
  id: z.string(), name: z.string(), district: z.string(), address: z.string().default(''),
  capacity: z.number().int().min(1), groundFloorSeats: z.number().int().min(0), scribeSeats: z.number().int().min(0),
});

export function allocationModule(d: Deps, cfg: AllocationConfig): ServiceModule {
  const { db, clock, emit, store } = d;
  const r = Router();
  const nowIso = () => clock.now().toISOString();

  // ------------------------------------------------------------------ admin API
  r.post('/admin/centres/bulk', requireRole('controller', 'admin'), async (req, res) => {
    const items = z.array(centreInput).parse(req.body.centres);
    await db.tx(async (tx) => {
      for (const c of items) {
        const ins = await tx.query(
          `INSERT INTO centres (id, name, district, address, capacity, ground_floor_seats, scribe_seats) VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (id) DO NOTHING RETURNING id`, [c.id, c.name, c.district, c.address, c.capacity, c.groundFloorSeats, c.scribeSeats]);
        if (ins.length) await emit.emit(tx, EV.CentreRegistered, 1, c.id, c);
      }
    });
    res.json({ count: items.length });
  });

  r.get('/admin/centres', requireRole('controller', 'admin', 'helpdesk'), async (_req, res) => {
    res.json(await db.query(`
      SELECT c.*, coalesce(json_object_agg(o.shift, o.n) FILTER (WHERE o.shift IS NOT NULL), '{}') AS occupancy
        FROM centres c LEFT JOIN (SELECT centre_id, shift, count(*)::int n FROM seat_assignments WHERE status='active' GROUP BY 1,2) o
          ON o.centre_id = c.id GROUP BY c.id ORDER BY c.district, c.id`));
  });

  r.post('/admin/allocation/runs', requireRole('controller', 'admin'), async (req, res) => {
    const { mode } = z.object({ mode: z.enum(['commit', 'verify']).default('commit') }).parse(req.body ?? {});
    const id = randomUUID();
    await db.tx(async (tx) => {
      await tx.query(`INSERT INTO allocation_runs (id, mode, status, algorithm_version, created_at) VALUES ($1,$2,'queued',$3,$4)`, [id, mode, ALGORITHM_VERSION, nowIso()]);
      await emit.job(tx, JOBS.allocation.name, 'allocation.run', id, { runId: id }, { id });
    });
    res.status(202).json({ runId: id, status: 'queued' });
  });

  r.get('/admin/allocation/runs/:id', requireRole('controller', 'admin'), async (req, res) => {
    const [run] = await db.query(`SELECT * FROM allocation_runs WHERE id=$1`, [String(req.params.id)]);
    if (!run) throw new HttpError(404, 'no such run');
    res.json(run);
  });

  r.post('/admin/centres/:id/cancel', requireRole('controller', 'admin'), async (req, res) => {
    const { reason } = z.object({ reason: z.string().min(3) }).parse(req.body);
    const [c] = await db.query(`SELECT id FROM centres WHERE id=$1`, [String(req.params.id)]);
    if (!c) throw new HttpError(404, 'no such centre');
    const jobId = randomUUID();
    await db.tx((tx) => emit.job(tx, JOBS.allocation.name, 'centre.cancel', String(req.params.id), { centreId: String(req.params.id), reason }, { id: jobId }));
    res.status(202).json({ jobId, status: 'queued' });
  });

  r.post('/admin/admit-cards/release', requireRole('controller', 'admin'), async (_req, res) => {
    const jobId = randomUUID();
    await db.tx((tx) => emit.job(tx, JOBS.allocation.name, 'cards.release', 'release', {}, { id: jobId }));
    res.status(202).json({ jobId, status: 'queued' });
  });

  r.get('/admin/admit-cards/progress', requireRole('controller', 'admin', 'helpdesk'), async (_req, res) => {
    res.json(await progress());
  });

  /** Invigilator roster for a centre/shift: photos are visible to the centre's own staff only. */
  r.get('/centre/roster', requireRole('centre', 'controller', 'admin'), async (req, res) => {
    const centreId = req.principal!.role === 'centre' ? req.principal!.centreId : String(req.query.centreId);
    const shift = Number(req.query.shift ?? 1);
    res.json(await db.query(
      `SELECT sa.roll_no, sa.seat_no, sa.ground_floor, sa.scribe, c.name FROM seat_assignments sa JOIN candidates c ON c.applicant_id = sa.applicant_id
        WHERE sa.centre_id=$1 AND sa.shift=$2 AND sa.status='active' ORDER BY sa.seat_no`, [centreId, shift]));
  });

  r.get('/admin/allocation/readiness', requireRole('controller', 'admin'), async (_req, res) => {
    const [x] = await db.query(`SELECT count(*)::int AS candidates, count(*) FILTER (WHERE fee_ok)::int AS "feeOk" FROM candidates`);
    res.json(x);
  });

  /** Active seat assignments, paged by roll number (for audits and the scenario runner). */
  r.get('/admin/assignments', requireRole('controller', 'admin'), async (req, res) => {
    const after = String(req.query.after ?? '');
    const limit = Math.min(Number(req.query.limit ?? 1000), 10000);
    const centre = req.query.centreId ? String(req.query.centreId) : null;
    res.json(await db.query(
      `SELECT sa.applicant_id, sa.roll_no, sa.centre_id, sa.shift, sa.seat_no, sa.ground_floor, sa.scribe, sa.reason, c.application_no, c.dob::text AS dob
         FROM seat_assignments sa JOIN candidates c ON c.applicant_id = sa.applicant_id
        WHERE sa.status='active' AND sa.roll_no > $1 AND ($3::text IS NULL OR sa.centre_id = $3) ORDER BY sa.roll_no LIMIT $2`, [after, limit, centre]));
  });

  async function progress() {
    const [p] = await db.query(`
      SELECT count(*) FILTER (WHERE status='ready')::int AS ready, count(*) FILTER (WHERE status='pending')::int AS pending,
             count(*) FILTER (WHERE status='pending' AND priority >= ${PRIORITY.urgent})::int AS urgent_pending,
             count(*) FILTER (WHERE status IN ('ready','pending'))::int AS current_total,
             count(*) FILTER (WHERE status='revoked')::int AS revoked
        FROM admit_cards`);
    const [rel] = await db.query(`SELECT released_at FROM card_release WHERE id=1`);
    return { ...p, releasedAt: rel?.released_at ?? null };
  }

  // ------------------------------------------------------------------ allocation jobs
  async function loadCentres(tx: Db, where = `status='active'`): Promise<(AllocCentre & { name: string })[]> {
    return (await tx.query(`SELECT * FROM centres WHERE ${where}`)).map((c: any) => ({
      id: c.id, name: c.name, district: c.district, capacity: c.capacity, groundFloorSeats: c.ground_floor_seats, scribeSeats: c.scribe_seats,
    }));
  }

  async function runAllocation(runId: string) {
    await db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [ALLOC_LOCK]);
      const [run] = await tx.query(`SELECT * FROM allocation_runs WHERE id=$1 FOR UPDATE`, [runId]);
      if (!run || run.status === 'completed') return; // duplicate delivery
      const [committed] = await tx.query(`SELECT * FROM allocation_runs WHERE mode='commit' AND status='completed' ORDER BY created_at LIMIT 1`);
      const mode = committed ? 'verify' : run.mode;
      // A verify run reproduces the committed run's inputs: centres cancelled after it count as they were then.
      const centres = await loadCentres(tx, committed ? `status='active' OR cancelled_at > '${new Date(committed.finished_at).toISOString()}'` : `status='active'`);
      const cands: AllocCandidate[] = (await tx.query(
        `SELECT applicant_id, applied_at, district_prefs, ground_floor, scribe FROM candidates WHERE fee_ok`)).map((c: any) => ({
        id: c.applicant_id, appliedAt: new Date(c.applied_at).getTime(), prefs: c.district_prefs, groundFloor: c.ground_floor, scribe: c.scribe,
      }));
      const t0 = Date.now();
      const result = allocate(cands, centres);
      log.info({ runId, mode, candidates: cands.length, ms: Date.now() - t0 }, 'allocation computed');
      const outside = result.placements.filter((p) => p.outsidePreference).length;
      if (mode === 'verify') {
        await tx.query(
          `UPDATE allocation_runs SET mode='verify', status='completed', input_hash=$2, output_hash=$3, matches_committed=$4, allocated=$5,
             unallocated=$6, outside_preference=$7, finished_at=$8 WHERE id=$1`,
          [runId, result.inputHash, result.outputHash, result.outputHash === committed.output_hash, result.placements.length, result.unallocated.length, outside, nowIso()]);
        return;
      }
      const at = nowIso();
      const byId = new Map(cands.map((c) => [c.id, c]));
      const centreById = new Map(centres.map((c) => [c.id, c]));
      for (let i = 0; i < result.placements.length; i += 5000) {
        const chunk = result.placements.slice(i, i + 5000);
        const ids = chunk.map(() => randomUUID());
        await tx.query(
          `INSERT INTO seat_assignments (id, applicant_id, roll_no, centre_id, shift, seat_no, ground_floor, scribe, outside_preference, run_id, reason, status, created_at)
           SELECT * , $10::uuid, 'initial', 'active', $11::timestamptz FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::int[], $6::int[], $7::bool[], $8::bool[], $9::bool[])`,
          [ids, chunk.map((p) => p.applicantId), chunk.map((p) => p.rollNo), chunk.map((p) => p.centreId), chunk.map((p) => p.shift), chunk.map((p) => p.seatNo),
            chunk.map((p) => p.groundFloor), chunk.map((p) => byId.get(p.applicantId)!.scribe), chunk.map((p) => p.outsidePreference), runId, at]);
        await emit.emitMany(tx, EV.SeatAssigned, 1, chunk.map((p, j) => {
          const c = centreById.get(p.centreId)!;
          return { key: p.applicantId, payload: {
            assignmentId: ids[j], applicantId: p.applicantId, rollNo: p.rollNo, centreId: p.centreId, centreName: c.name, district: c.district,
            shift: p.shift, seatNo: p.seatNo, groundFloor: p.groundFloor, outsidePreference: p.outsidePreference, reason: 'initial', supersedes: null,
          } };
        }));
      }
      await tx.query(
        `UPDATE allocation_runs SET status='completed', input_hash=$2, output_hash=$3, allocated=$4, unallocated=$5, outside_preference=$6, finished_at=$7 WHERE id=$1`,
        [runId, result.inputHash, result.outputHash, result.placements.length, result.unallocated.length, outside, nowIso()]);
      await emit.emit(tx, EV.AllocationCompleted, 1, runId, { runId, inputHash: result.inputHash, outputHash: result.outputHash, allocated: result.placements.length, unallocated: result.unallocated.length, outsidePreference: outside });
    });
  }

  /** Current occupancy of every active unit (centre x shift), with occupied seat numbers. */
  async function loadUnits(tx: Db, shift: number): Promise<Map<string, Unit[]>> {
    const centres = await loadCentres(tx);
    const occ = await tx.query(`SELECT sa.centre_id, sa.seat_no FROM seat_assignments sa JOIN centres c ON c.id = sa.centre_id
                                 WHERE sa.status='active' AND sa.shift=$1 AND c.status='active'`, [shift]);
    const scribeUsed = await tx.query(`SELECT centre_id, count(*)::int n FROM seat_assignments WHERE status='active' AND shift=$1 AND scribe GROUP BY 1`, [shift]);
    const units = new Map<string, Unit>();
    for (const c of centres) units.set(c.id, { centreId: c.id, district: c.district, shift, capacity: c.capacity, gfSeats: Math.min(c.groundFloorSeats, c.capacity), gfTaken: 0, upperTaken: 0, scribeLeft: c.scribeSeats, occupied: new Set() });
    for (const o of occ) {
      const u = units.get(o.centre_id)!;
      u.occupied!.add(o.seat_no);
      if (o.seat_no <= u.gfSeats) u.gfTaken++; else u.upperTaken++;
    }
    for (const s of scribeUsed) { const u = units.get(s.centre_id); if (u) u.scribeLeft -= s.n; }
    const byDistrict = new Map<string, Unit[]>();
    for (const u of units.values()) {
      if (!byDistrict.has(u.district)) byDistrict.set(u.district, []);
      byDistrict.get(u.district)!.push(u);
    }
    return byDistrict;
  }

  /**
   * Scenario 3. Only candidates at the cancelled centre move. Each keeps their
   * shift and roll number (their paper and their sheet identity do not change)
   * and goes, in the allocation order, to the same district first, then their
   * own preferences, then any district. Their old card is revoked and a new one
   * is queued at urgent priority. Re-running the job is a no-op.
   */
  async function cancelCentre(centreId: string, reason: string) {
    await db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [ALLOC_LOCK]);
      const [centre] = await tx.query(`SELECT * FROM centres WHERE id=$1 FOR UPDATE`, [centreId]);
      if (!centre) return;
      if (centre.status !== 'cancelled') {
        await tx.query(`UPDATE centres SET status='cancelled', cancelled_at=$2 WHERE id=$1`, [centreId, nowIso()]);
      }
      const affected = await tx.query(
        `SELECT sa.*, c.district_prefs, c.applied_at, c.ground_floor AS need_gf, c.scribe AS need_scribe
           FROM seat_assignments sa JOIN candidates c ON c.applicant_id = sa.applicant_id
          WHERE sa.centre_id=$1 AND sa.status='active'`, [centreId]);
      affected.sort((a: any, b: any) =>
        Number(needsAccess({ groundFloor: b.need_gf, scribe: b.need_scribe })) - Number(needsAccess({ groundFloor: a.need_gf, scribe: a.need_scribe }))
        || new Date(a.applied_at).getTime() - new Date(b.applied_at).getTime() || (a.applicant_id < b.applicant_id ? -1 : 1));
      const unitsByShift = new Map<number, Map<string, Unit[]>>();
      const centreNames = new Map((await tx.query(`SELECT id, name, district FROM centres`)).map((c: any) => [c.id, c]));
      let moved = 0; const stranded: string[] = [];
      for (const a of affected) {
        if (!unitsByShift.has(a.shift)) unitsByShift.set(a.shift, await loadUnits(tx, a.shift));
        const units = unitsByShift.get(a.shift)!;
        const need = { groundFloor: a.need_gf, scribe: a.need_scribe };
        const order = [...new Set([centre.district, ...a.district_prefs, ...[...units.keys()].sort()])];
        let unit: Unit | undefined;
        for (const dist of order) { unit = pickUnit(units.get(dist) ?? [], need, [dist]); if (unit) break; }
        if (!unit) { stranded.push(a.applicant_id); continue; }
        const seat = place(unit, need);
        const newId = randomUUID();
        await tx.query(`UPDATE seat_assignments SET status='superseded', superseded_at=$2 WHERE id=$1`, [a.id, nowIso()]);
        await tx.query(
          `INSERT INTO seat_assignments (id, applicant_id, roll_no, centre_id, shift, seat_no, ground_floor, scribe, outside_preference, run_id, reason, status, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'centre_cancelled','active',$11)`,
          [newId, a.applicant_id, a.roll_no, unit.centreId, a.shift, seat.seatNo, seat.gf, a.scribe, !a.district_prefs.includes(unit.district), a.run_id, nowIso()]);
        const c = centreNames.get(unit.centreId)!;
        await emit.emit(tx, EV.SeatAssigned, 1, a.applicant_id, {
          assignmentId: newId, applicantId: a.applicant_id, rollNo: a.roll_no, centreId: unit.centreId, centreName: c.name, district: c.district,
          shift: a.shift, seatNo: seat.seatNo, groundFloor: seat.gf, outsidePreference: !a.district_prefs.includes(unit.district), reason: 'centre_cancelled', supersedes: a.id,
        });
        await reissueCard(tx, a.applicant_id, newId, 'centre_cancelled');
        moved++;
      }
      if (stranded.length) log.error({ centreId, stranded: stranded.length }, 'no capacity left for some candidates of cancelled centre');
      await emit.emit(tx, EV.CentreCancelled, 1, centreId, { centreId, reason, moved, stranded });
    });
  }

  /** Revoke the current card (if any) and queue a new version at urgent priority. Only if cards were released. */
  async function reissueCard(tx: Db, applicantId: string, assignmentId: string | null, reason: string) {
    const [cur] = await tx.query(`SELECT * FROM admit_cards WHERE applicant_id=$1 AND status IN ('pending','ready') FOR UPDATE`, [applicantId]);
    if (!cur) return; // cards not released for this candidate yet: the bulk run will use the latest data
    const [cand] = await tx.query(`SELECT photo_version FROM candidates WHERE applicant_id=$1`, [applicantId]);
    const newId = randomUUID();
    await tx.query(`UPDATE admit_cards SET status='revoked', revoked_at=$2, revoke_reason=$3, replaced_by=$4 WHERE id=$1`, [cur.id, nowIso(), reason, newId]);
    await tx.query(
      `INSERT INTO admit_cards (id, applicant_id, version, assignment_id, photo_version, status, priority, qr_token, reason, enqueued_at, created_at)
       VALUES ($1,$2,$3,$4,$5,'pending',$6, replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-',''), $7, $8, $8)`,
      [newId, applicantId, cur.version + 1, assignmentId ?? cur.assignment_id, cand.photo_version, PRIORITY.urgent, reason, nowIso()]);
    await emit.emit(tx, EV.AdmitCardRevoked, 1, applicantId, { cardId: cur.id, applicantId, qrToken: cur.qr_token, reason, replacedBy: newId });
    await emit.emit(tx, EV.AdmitCardQueued, 1, applicantId, { cardId: newId, applicantId, version: cur.version + 1, priority: 'urgent', reason });
    await emit.job(tx, JOBS.admitCard.name, 'card.generate', newId, { cardId: newId }, { priority: PRIORITY.urgent });
  }

  async function releaseCards() {
    await db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [ALLOC_LOCK]);
      // Idempotent: only candidates with an active seat and no current card get one.
      const ins = await tx.query(`
        INSERT INTO admit_cards (id, applicant_id, version, assignment_id, photo_version, status, priority, qr_token, reason, created_at)
        SELECT gen_random_uuid(), sa.applicant_id,
               coalesce((SELECT max(version) FROM admit_cards x WHERE x.applicant_id = sa.applicant_id), 0) + 1,
               sa.id, c.photo_version, 'pending', ${PRIORITY.bulk},
               replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-',''), 'release', $1
          FROM seat_assignments sa JOIN candidates c ON c.applicant_id = sa.applicant_id
         WHERE sa.status='active' AND NOT EXISTS (SELECT 1 FROM admit_cards k WHERE k.applicant_id = sa.applicant_id AND k.status IN ('pending','ready'))
        RETURNING id`, [nowIso()]);
      const [{ n }] = await tx.query(`SELECT count(*)::int n FROM admit_cards WHERE status IN ('pending','ready')`);
      await tx.query(`INSERT INTO card_release (id, released_at, total) VALUES (1,$1,$2) ON CONFLICT (id) DO UPDATE SET total=$2`, [nowIso(), n]);
      log.info({ created: ins.length, total: n }, 'admit cards released');
    });
    await dispatchPending();
  }

  /**
   * Feeds pending cards to the work queue in pages. Re-enqueues anything still
   * pending after 10 minutes, so a lost message or a dead worker can only delay
   * a card, never drop it. Duplicates are harmless (the worker checks status).
   */
  async function dispatchPending(limit = 5000) {
    return db.tx(async (tx) => {
      const stale = new Date(clock.now().getTime() - 10 * 60_000).toISOString();
      const rows = await tx.query(
        `SELECT id, priority FROM admit_cards WHERE status='pending' AND (enqueued_at IS NULL OR enqueued_at < $1)
          ORDER BY priority DESC, created_at LIMIT $2 FOR UPDATE SKIP LOCKED`, [stale, limit]);
      if (!rows.length) return 0;
      await tx.query(`UPDATE admit_cards SET enqueued_at=$2 WHERE id = ANY($1::uuid[])`, [rows.map((x: any) => x.id), nowIso()]);
      for (const row of rows) await emit.job(tx, JOBS.admitCard.name, 'card.generate', row.id, { cardId: row.id }, { priority: row.priority });
      return rows.length;
    });
  }

  async function generateCard(cardId: string) {
    const [c] = await db.query(`
      SELECT k.*, sa.roll_no, sa.centre_id, sa.shift, sa.seat_no, sa.ground_floor, sa.scribe AS sa_scribe, sa.status AS sa_status,
             cn.application_no, cn.name, cn.dob::text AS dob, cn.photo_key, ct.name AS centre_name, ct.address, ct.district
        FROM admit_cards k JOIN seat_assignments sa ON sa.id = k.assignment_id JOIN candidates cn ON cn.applicant_id = k.applicant_id
        JOIN centres ct ON ct.id = sa.centre_id WHERE k.id=$1`, [cardId]);
    if (!c || c.status !== 'pending') return; // duplicate or superseded: nothing to do
    const photo = c.photo_key ? await store.get(c.photo_key) : undefined;
    const pdf = await renderAdmitCard({
      cardId: c.id, version: c.version, applicationNo: c.application_no, rollNo: c.roll_no, name: c.name, dob: c.dob,
      centreName: c.centre_name, centreAddress: c.address, district: c.district, shift: c.shift, shiftTime: SHIFT_TIMES[c.shift] ?? '',
      seatNo: c.seat_no, groundFloor: c.ground_floor, scribe: c.sa_scribe, verifyUrl: `${cfg.publicUrl}/verify/${c.qr_token}`, photo,
    });
    const key = `admit-cards/${c.applicant_id}/${c.id}.pdf`; // deterministic: a retry overwrites, never duplicates
    await store.put(key, pdf, 'application/pdf');
    await allocationFaults.afterPdfStored?.(); // crash point for scenario 4 (file written, row not yet updated)
    await db.tx(async (tx) => {
      const done = await tx.query(`UPDATE admit_cards SET status='ready', object_key=$2, generated_at=$3 WHERE id=$1 AND status='pending' RETURNING id`, [c.id, key, nowIso()]);
      if (!done.length) return; // revoked while we rendered: the replacement is already queued
      await emit.emit(tx, EV.AdmitCardIssued, 1, c.applicant_id, {
        cardId: c.id, applicantId: c.applicant_id, version: c.version, rollNo: c.roll_no, centreId: c.centre_id, centreName: c.centre_name,
        district: c.district, shift: c.shift, seatNo: c.seat_no, objectKey: key, qrToken: c.qr_token, reason: c.reason, photoVersion: c.photo_version,
      });
    });
  }

  // ------------------------------------------------------------------ consumers
  const consumers: ServiceModule['consumers'] = [{
    queue: 'allocation.events',
    patterns: [EV.ApplicantRegistered, EV.FeeConfirmed, EV.ApplicantPhotoUpdated],
    handler: async (env: Envelope) => {
      const p = env.payload;
      await once(db, 'allocation.events', env, async (tx) => {
        if (env.type === EV.ApplicantRegistered) {
          await tx.query(
            `INSERT INTO candidates (applicant_id, application_no, name, dob, district_prefs, ground_floor, scribe, applied_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (applicant_id) DO NOTHING`,
            [p.applicantId, p.applicationNo, p.name, p.dob, p.districtPrefs, p.groundFloor, p.scribe, p.appliedAt]);
          return;
        }
        // Out-of-order: a fee or photo event can overtake the registration event. Fail -> retried with back-off.
        const [cand] = await tx.query(`SELECT * FROM candidates WHERE applicant_id=$1 FOR UPDATE`, [p.applicantId]);
        if (!cand) throw new Error(`candidate ${p.applicantId} not known yet`);
        if (env.type === EV.FeeConfirmed) {
          await tx.query(`UPDATE candidates SET fee_ok=true WHERE applicant_id=$1`, [p.applicantId]);
        } else if (env.type === EV.ApplicantPhotoUpdated) {
          if (p.photoVersion <= cand.photo_version) return; // older photo event arriving late
          await tx.query(`UPDATE candidates SET photo_key=$2, photo_version=$3 WHERE applicant_id=$1`, [p.applicantId, p.photoKey, p.photoVersion]);
          await reissueCard(tx, p.applicantId, null, 'photo_updated'); // scenario 5: only this card, urgent
        }
      });
    },
  }];

  // ------------------------------------------------------------------ workers
  const workers: ServiceModule['workers'] = [
    {
      queue: JOBS.allocation.name, patterns: [], prefetch: 1,
      handler: async (env) => {
        if (env.type === 'allocation.run') await runAllocation(env.payload.runId);
        else if (env.type === 'centre.cancel') await cancelCentre(env.payload.centreId, env.payload.reason);
        else if (env.type === 'cards.release') await releaseCards();
      },
    },
    {
      queue: JOBS.admitCard.name, patterns: [], prefetch: 4,
      handler: async (env) => generateCard(env.payload.cardId),
    },
  ];

  // ------------------------------------------------------------------ sweepers
  const sweepers: ServiceModule['sweepers'] = [
    { name: 'card-dispatcher', everyMs: 2000, run: () => dispatchPending() },
    {
      name: 'card-progress', everyMs: 3000,
      run: async () => {
        const [rel] = await db.query(`SELECT * FROM card_release WHERE id=1`);
        if (!rel) return;
        const p = await progress();
        if (p.ready === rel.last_progress_ready) return;
        await db.tx(async (tx) => {
          await tx.query(`UPDATE card_release SET last_progress_ready=$1 WHERE id=1`, [p.ready]);
          await emit.emit(tx, EV.AdmitCardRunProgress, 1, 'release', { ...p, at: nowIso() });
        });
      },
    },
  ];

  const invariants = async (): Promise<InvariantResult[]> => {
    const overfull = await db.query(`
      SELECT sa.centre_id, sa.shift, count(*)::int n, max(c.capacity) cap FROM seat_assignments sa JOIN centres c ON c.id = sa.centre_id
       WHERE sa.status='active' GROUP BY 1,2 HAVING count(*) > max(c.capacity) OR max(sa.seat_no) > max(c.capacity)`);
    const inCancelled = await db.query(`SELECT count(*)::int n FROM seat_assignments sa JOIN centres c ON c.id=sa.centre_id WHERE sa.status='active' AND c.status='cancelled'`);
    const multi = await db.query(`SELECT applicant_id FROM seat_assignments WHERE status='active' GROUP BY 1 HAVING count(*) > 1`);
    const [committed] = await db.query(`SELECT 1 FROM allocation_runs WHERE mode='commit' AND status='completed' LIMIT 1`);
    const noSeat = committed ? await db.query(`SELECT applicant_id FROM candidates c WHERE fee_ok AND NOT EXISTS (SELECT 1 FROM seat_assignments s WHERE s.applicant_id=c.applicant_id AND s.status='active') LIMIT 5`) : [];
    const access = await db.query(`
      SELECT sa.applicant_id FROM seat_assignments sa JOIN candidates c ON c.applicant_id=sa.applicant_id JOIN centres ct ON ct.id=sa.centre_id
       WHERE sa.status='active' AND (c.ground_floor OR c.scribe) AND sa.seat_no > ct.ground_floor_seats LIMIT 5`);
    const scribe = await db.query(`
      SELECT sa.centre_id, sa.shift FROM seat_assignments sa JOIN centres ct ON ct.id=sa.centre_id
       WHERE sa.status='active' AND sa.scribe GROUP BY 1,2 HAVING count(*) > max(ct.scribe_seats)`);
    const badCards = await db.query(`
      SELECT k.id FROM admit_cards k JOIN seat_assignments sa ON sa.id=k.assignment_id
       WHERE k.status IN ('pending','ready') AND sa.status <> 'active' LIMIT 5`);
    const staleCards = await db.query(`
      SELECT k.id FROM admit_cards k JOIN candidates c ON c.applicant_id=k.applicant_id
       WHERE k.status='ready' AND k.photo_version < c.photo_version LIMIT 5`);
    const runs = await db.query(`SELECT id FROM allocation_runs WHERE mode='verify' AND status='completed' AND matches_committed = false`);
    return [
      { name: 'I2.no-centre-shift-overfilled', ok: overfull.length === 0 && inCancelled[0].n === 0, detail: { overfull, inCancelled: inCancelled[0].n } },
      { name: 'I3.exactly-one-seat-each', ok: multi.length === 0 && noSeat.length === 0, detail: { multi: multi.slice(0, 5), noSeat } },
      { name: 'I3.rerun-identical', ok: runs.length === 0, detail: runs },
      { name: 'allocation.accessibility-met', ok: access.length === 0 && scribe.length === 0, detail: { access, scribe } },
      { name: 'I8.current-card-matches-seat-and-photo', ok: badCards.length === 0 && staleCards.length === 0, detail: { badCards, staleCards } },
    ];
  };

  return { name: 'allocation', router: r, consumers, workers, sweepers, invariants };
}

/** Test hook: crash a card worker between writing the PDF and recording it (scenario 4). */
export const allocationFaults: { afterPdfStored?: () => Promise<void> | void } = {};
