import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, boolean, timestamp, jsonb, primaryKey, index } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../shared/schema-common.js';

/** Who sits where (from allocation's SeatAssigned events). Roll number is stable across moves. */
export const roster = pgTable('roster', {
  rollNo: text('roll_no').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  centreId: text('centre_id').notNull(),
  shift: integer('shift').notNull(),
  assignedAt: timestamp('assigned_at', { withTimezone: true, precision: 3 }).notNull(),
}, (t) => [index('roster_centre').on(t.centreId, t.shift)]);

/** Latest attendance per roll number by the centre's own recorded time (late / out-of-order safe). */
export const attendance = pgTable('attendance', {
  rollNo: text('roll_no').primaryKey(),
  centreId: text('centre_id').notNull(),
  shift: integer('shift').notNull(),
  present: boolean('present').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true, precision: 3 }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
});

/** A centre's "attendance for this shift is complete" marker. */
export const attendanceClosures = pgTable('attendance_closures', {
  centreId: text('centre_id').notNull(),
  shift: integer('shift').notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.centreId, t.shift] })]);

export const uploadBatches = pgTable('upload_batches', {
  id: text('id').primaryKey(),
  hubId: text('hub_id').notNull(),
  manifest: jsonb('manifest').notNull(),  // [{ sheetId, sha256 }]
  expected: integer('expected').notNull(),
  received: integer('received').notNull().default(0),
  duplicates: integer('duplicates').notNull().default(0),
  status: text('status').notNull(),       // open | complete
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const batchItems = pgTable('batch_items', {
  batchId: text('batch_id').notNull(),
  sheetId: text('sheet_id').notNull(),
  duplicate: boolean('duplicate').notNull(),   // sheet was already known from another upload
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.batchId, t.sheetId] })]);

/** One row per physical sheet (printed serial). Uploading it again never creates a second row. */
export const sheets = pgTable('sheets', {
  sheetId: text('sheet_id').primaryKey(),
  sha256: text('sha256').notNull(),
  imageKey: text('image_key').notNull(),
  firstBatchId: text('first_batch_id').notNull(),
  rollNo: text('roll_no'),
  shift: integer('shift'),
  status: text('status').notNull(),  // received | needs_review | read | flagged | corrupt
  flagReason: text('flag_reason'),   // absent | corrupt | unknown_roll | duplicate_roll
  answers: text('answers'),
  readBy: text('read_by'),           // omr | human
  receipts: integer('receipts').notNull().default(1),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, (t) => [index('sheets_by_roll').on(t.rollNo), index('sheets_by_status').on(t.status, t.shift)]);

export const reviewTasks = pgTable('review_tasks', {
  sheetId: text('sheet_id').primaryKey(),
  reason: text('reason').notNull(),
  ambiguous: jsonb('ambiguous').notNull(),
  status: text('status').notNull(),   // open | done
  claimedBy: text('claimed_by'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  doneAt: timestamp('done_at', { withTimezone: true }),
}, (t) => [index('open_reviews').on(t.createdAt).where(sql`status = 'open'`)]);

/** Each time scanning declares a shift complete (re-closed with a higher version if it reopens). */
export const shiftClosures = pgTable('shift_closures', {
  shift: integer('shift').primaryKey(),
  version: integer('version').notNull(),
  fingerprint: text('fingerprint').notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }).notNull(),
});
