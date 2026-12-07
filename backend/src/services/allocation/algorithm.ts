import { sha256, canonical } from '../../shared/hash.js';

/**
 * Seat allocation, as a pure function so it is deterministic by construction
 * and testable at full scale (9 lakh) in memory.
 *
 * Rules (docs/solution.md, "Allocation"):
 *  1. Only fee-confirmed candidates are allocated.
 *  2. Candidates needing accessibility (ground floor / scribe) are placed
 *     first, so a general applicant who applied earlier can never take the
 *     last ground-floor seat a disabled candidate needs.
 *  3. Within each group: earlier application time first (ties: applicant id).
 *  4. Each candidate gets the first of their 3 district preferences that has
 *     a suitable seat; inside a district, the centre-shift with the most free
 *     seats (ties: centre id, then shift) so load spreads evenly.
 *  5. If none of the 3 districts has room: the first district in code order
 *     that does, flagged `outsidePreference` (every candidate still holds a seat).
 *  6. Seats 1..groundFloorSeats are the ground floor. Accessibility candidates
 *     take ground-floor seats; scribe candidates also consume a scribe slot.
 *     Others take upper-floor seats first, then leftover ground-floor seats.
 * No randomness, no clock, no iteration over unordered maps.
 */
export const ALGORITHM_VERSION = 'alloc-v1';

export interface AllocCandidate { id: string; appliedAt: number; prefs: string[]; groundFloor: boolean; scribe: boolean }
export interface AllocCentre { id: string; district: string; capacity: number; groundFloorSeats: number; scribeSeats: number }
export interface Placement { applicantId: string; centreId: string; shift: number; seatNo: number; groundFloor: boolean; outsidePreference: boolean; rollNo: string }
export interface AllocResult { placements: Placement[]; unallocated: string[]; inputHash: string; outputHash: string }

export const SHIFTS = [1, 2, 3] as const;

export interface Unit {
  centreId: string; district: string; shift: number;
  capacity: number; gfSeats: number;
  gfTaken: number; upperTaken: number; scribeLeft: number;
  // seat numbers already occupied (used when reassigning into a partly-filled unit)
  occupied?: Set<number>;
}
const free = (u: Unit) => u.capacity - u.gfTaken - u.upperTaken;

const cmpCand = (a: AllocCandidate, b: AllocCandidate) => a.appliedAt - b.appliedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function needsAccess(c: { groundFloor: boolean; scribe: boolean }) { return c.groundFloor || c.scribe; }

export function fits(u: Unit, c: { groundFloor: boolean; scribe: boolean }) {
  if (free(u) <= 0) return false;
  if (needsAccess(c)) return u.gfTaken < u.gfSeats && (!c.scribe || u.scribeLeft > 0);
  return true;
}

/** Most free seats first; ties by centre id then shift. */
export function better(a: Unit, b: Unit) {
  return free(a) - free(b) || (a.centreId < b.centreId ? 1 : a.centreId > b.centreId ? -1 : 0) || b.shift - a.shift;
}

function nextSeat(u: Unit, wantGf: boolean): { seatNo: number; gf: boolean } {
  const take = (lo: number, hi: number) => {
    for (let s = lo; s <= hi; s++) if (!u.occupied?.has(s)) { u.occupied?.add(s); return s; }
    return -1;
  };
  if (wantGf) {
    const s = u.occupied ? take(1, u.gfSeats) : u.gfTaken + 1;
    u.gfTaken++;
    return { seatNo: s, gf: true };
  }
  if (u.upperTaken < u.capacity - u.gfSeats) {
    const s = u.occupied ? take(u.gfSeats + 1, u.capacity) : u.gfSeats + u.upperTaken + 1;
    u.upperTaken++;
    return { seatNo: s, gf: false };
  }
  const s = u.occupied ? take(1, u.gfSeats) : u.gfTaken + 1;
  u.gfTaken++;
  return { seatNo: s, gf: true };
}

export function pickUnit(units: Unit[], c: { groundFloor: boolean; scribe: boolean }, districts: string[]): Unit | undefined {
  let best: Unit | undefined;
  for (const u of units) {
    if (!districts.includes(u.district) || !fits(u, c)) continue;
    if (!best || better(u, best) > 0) best = u;
  }
  return best;
}

export function place(u: Unit, c: { groundFloor: boolean; scribe: boolean }) {
  const seat = nextSeat(u, needsAccess(c));
  if (c.scribe) u.scribeLeft--;
  return seat;
}

export function buildUnits(centres: AllocCentre[], shifts: readonly number[] = SHIFTS): Map<string, Unit[]> {
  const byDistrict = new Map<string, Unit[]>();
  for (const c of [...centres].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    for (const s of shifts) {
      const u: Unit = { centreId: c.id, district: c.district, shift: s, capacity: c.capacity, gfSeats: Math.min(c.groundFloorSeats, c.capacity), gfTaken: 0, upperTaken: 0, scribeLeft: c.scribeSeats };
      if (!byDistrict.has(c.district)) byDistrict.set(c.district, []);
      byDistrict.get(c.district)!.push(u);
    }
  }
  return byDistrict;
}

export function hashInput(cands: AllocCandidate[], centres: AllocCentre[]) {
  const cs = [...cands].sort(cmpCand).map((c) => [c.id, c.appliedAt, c.prefs, c.groundFloor, c.scribe]);
  const ct = [...centres].sort((a, b) => (a.id < b.id ? -1 : 1)).map((c) => [c.id, c.district, c.capacity, c.groundFloorSeats, c.scribeSeats]);
  return sha256(canonical({ v: ALGORITHM_VERSION, cs, ct }));
}

export function hashOutput(placements: Pick<Placement, 'applicantId' | 'centreId' | 'shift' | 'seatNo'>[]) {
  const rows = placements.map((p) => `${p.applicantId}|${p.centreId}|${p.shift}|${p.seatNo}`).sort();
  return sha256(rows.join('\n'));
}

export function allocate(candidates: AllocCandidate[], centres: AllocCentre[]): AllocResult {
  const inputHash = hashInput(candidates, centres);
  const byDistrict = buildUnits(centres);
  const allDistricts = [...byDistrict.keys()].sort();
  const ordered = [
    ...candidates.filter(needsAccess).sort(cmpCand),
    ...candidates.filter((c) => !needsAccess(c)).sort(cmpCand),
  ];
  const placements: Placement[] = [];
  const unallocated: string[] = [];
  let seq = 0;
  for (const c of ordered) {
    let unit: Unit | undefined;
    let outside = false;
    for (const d of c.prefs) {
      unit = pickUnit(byDistrict.get(d) ?? [], c, [d]);
      if (unit) break;
    }
    if (!unit) {
      for (const d of allDistricts) {
        unit = pickUnit(byDistrict.get(d)!, c, [d]);
        if (unit) { outside = true; break; }
      }
    }
    if (!unit) { unallocated.push(c.id); continue; }
    const seat = place(unit, c);
    seq++;
    placements.push({
      applicantId: c.id, centreId: unit.centreId, shift: unit.shift, seatNo: seat.seatNo, groundFloor: seat.gf,
      outsidePreference: outside, rollNo: `${unit.shift}${String(seq).padStart(7, '0')}`,
    });
  }
  return { placements, unallocated, inputHash, outputHash: hashOutput(placements) };
}
