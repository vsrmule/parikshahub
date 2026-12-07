import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, boolean, date, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../shared/schema-common.js';

/** Allocation's own copy of what it needs about applicants (built from registration events). */
export const candidates = pgTable('candidates', {
  applicantId: uuid('applicant_id').primaryKey(),
  applicationNo: text('application_no').notNull(),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  districtPrefs: text('district_prefs').array().notNull(),
  groundFloor: boolean('ground_floor').notNull(),
  scribe: boolean('scribe').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true, precision: 3 }).notNull(),
  feeOk: boolean('fee_ok').notNull().default(false),
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
});

export const centres = pgTable('centres', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  district: text('district').notNull(),
  address: text('address').notNull().default(''),
  capacity: integer('capacity').notNull(),               // seats per shift
  groundFloorSeats: integer('ground_floor_seats').notNull(), // seats 1..groundFloorSeats are on the ground floor
  scribeSeats: integer('scribe_seats').notNull(),
  status: text('status').notNull().default('active'),     // active | cancelled
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
});

export const allocationRuns = pgTable('allocation_runs', {
  id: uuid('id').primaryKey(),
  mode: text('mode').notNull(),         // commit | verify
  status: text('status').notNull(),     // queued | running | completed | failed
  algorithmVersion: text('algorithm_version').notNull(),
  inputHash: text('input_hash'),
  outputHash: text('output_hash'),
  matchesCommitted: boolean('matches_committed'),
  allocated: integer('allocated'),
  unallocated: integer('unallocated'),
  outsidePreference: integer('outside_preference'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  error: text('error'),
});

export const seatAssignments = pgTable('seat_assignments', {
  id: uuid('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  rollNo: text('roll_no').notNull(),
  centreId: text('centre_id').notNull().references(() => centres.id),
  shift: integer('shift').notNull(),
  seatNo: integer('seat_no').notNull(),
  groundFloor: boolean('ground_floor').notNull(),
  scribe: boolean('scribe').notNull(),
  outsidePreference: boolean('outside_preference').notNull(),
  runId: uuid('run_id').notNull(),
  reason: text('reason').notNull(),     // initial | centre_cancelled
  status: text('status').notNull(),     // active | superseded
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
}, (t) => [
  // Invariant 3: each candidate holds exactly one active seat.
  uniqueIndex('one_active_seat_per_candidate').on(t.applicantId).where(sql`status = 'active'`),
  // Invariant 2 (with the capacity trigger in migration 0001): a seat is held by at most one candidate.
  uniqueIndex('one_candidate_per_seat').on(t.centreId, t.shift, t.seatNo).where(sql`status = 'active'`),
  index('assignments_by_centre').on(t.centreId, t.shift),
]);

export const admitCards = pgTable('admit_cards', {
  id: uuid('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  version: integer('version').notNull(),
  assignmentId: uuid('assignment_id').notNull().references(() => seatAssignments.id),
  photoVersion: integer('photo_version').notNull(),
  status: text('status').notNull(),     // pending | ready | revoked
  priority: integer('priority').notNull(),
  qrToken: text('qr_token').notNull().unique(),
  objectKey: text('object_key'),
  reason: text('reason').notNull(),     // release | photo_updated | centre_cancelled
  enqueuedAt: timestamp('enqueued_at', { withTimezone: true }),
  generatedAt: timestamp('generated_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokeReason: text('revoke_reason'),
  replacedBy: uuid('replaced_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (t) => [
  uniqueIndex('card_version').on(t.applicantId, t.version),
  // Invariant 8 (with revocation): exactly one current card per candidate.
  uniqueIndex('one_current_card').on(t.applicantId).where(sql`status IN ('pending','ready')`),
  index('pending_cards').on(t.priority, t.createdAt).where(sql`status = 'pending'`),
]);

export const cardRelease = pgTable('card_release', {
  id: integer('id').primaryKey(),       // singleton row: 1
  releasedAt: timestamp('released_at', { withTimezone: true }).notNull(),
  total: integer('total').notNull(),
  lastProgressReady: integer('last_progress_ready').notNull().default(-1),
});
