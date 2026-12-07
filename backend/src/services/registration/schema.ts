import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, boolean, date, timestamp, jsonb, uniqueIndex, index } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../shared/schema-common.js';

export const applicants = pgTable('applicants', {
  id: uuid('id').primaryKey(),
  applicationNo: text('application_no').notNull().unique(),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  phone: text('phone').notNull(),
  email: text('email').notNull(),
  category: text('category').notNull().default('GEN'),
  districtPrefs: text('district_prefs').array().notNull(),
  deptPrefs: text('dept_prefs').array().notNull(),
  groundFloor: boolean('ground_floor').notNull().default(false),
  scribe: boolean('scribe').notNull().default(false),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  feeStatus: text('fee_status').notNull().default('unpaid'), // unpaid | paid | waived
  feePaymentId: uuid('fee_payment_id'),                     // the ONE payment that counts
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
  passwordHash: text('password_hash').notNull(),
  // learnt from allocation events (needed to scope objections to the candidate's own paper)
  rollNo: text('roll_no'),
  shift: integer('shift'),
});

/** Objection windows per shift, learnt from scoring's provisional-key events. */
export const objectionWindows = pgTable('objection_windows', {
  shift: integer('shift').primaryKey(),
  keyId: uuid('key_id').notNull(),
  opensAt: timestamp('opens_at', { withTimezone: true }).notNull(),
  closesAt: timestamp('closes_at', { withTimezone: true }).notNull(),
});

export const paymentAttempts = pgTable('payment_attempts', {
  id: uuid('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull().references(() => applicants.id),
  purpose: text('purpose').notNull(), // exam_fee | objection
  objectionId: uuid('objection_id'),
  amountPaise: integer('amount_paise').notNull(),
  gatewayRef: text('gateway_ref').notNull().unique(),
  status: text('status').notNull(), // pending | succeeded | failed
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
}, (t) => [
  // At most one OPEN exam-fee attempt per applicant: a retry after a timeout
  // reconciles the open attempt instead of starting a second charge.
  uniqueIndex('one_open_fee_attempt').on(t.applicantId).where(sql`purpose = 'exam_fee' AND status = 'pending'`),
  uniqueIndex('one_open_objection_attempt').on(t.objectionId).where(sql`purpose = 'objection' AND status = 'pending'`),
  index('pending_attempts').on(t.createdAt).where(sql`status = 'pending'`),
]);

/** Every gateway callback, deduplicated by the gateway's own event id. */
export const gatewayEvents = pgTable('gateway_events', {
  eventId: text('event_id').primaryKey(),
  gatewayRef: text('gateway_ref').notNull(),
  status: text('status').notNull(),
  source: text('source').notNull(), // callback | status_query
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  raw: jsonb('raw').notNull(),
});

export const objections = pgTable('objections', {
  id: uuid('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull().references(() => applicants.id),
  shift: integer('shift').notNull(),
  questionNo: integer('question_no').notNull(),
  claimedAnswer: text('claimed_answer').notNull(),
  reason: text('reason').notNull().default(''),
  status: text('status').notNull(), // awaiting_payment | filed | upheld | rejected
  paymentId: uuid('payment_id'),     // the ONE payment that counts
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (t) => [uniqueIndex('one_objection_per_question').on(t.applicantId, t.shift, t.questionNo)]);

/**
 * Exactly-once refunds: one row per payment, ever (unique payment_id). The row
 * id is also the idempotency key sent to the gateway, so a retried refund call
 * can never pay out twice.
 */
export const refunds = pgTable('refunds', {
  id: uuid('id').primaryKey(),
  paymentId: uuid('payment_id').notNull().unique().references(() => paymentAttempts.id),
  reason: text('reason').notNull(), // objection_upheld | duplicate_charge
  amountPaise: integer('amount_paise').notNull(),
  status: text('status').notNull(), // requested | completed
  gatewayRefundRef: text('gateway_refund_ref'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});
