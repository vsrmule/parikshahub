import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, timestamp, jsonb, uniqueIndex, index, bigserial } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../shared/schema-common.js';

export const contacts = pgTable('contacts', {
  applicantId: uuid('applicant_id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  email: text('email').notNull(),
});

/** One row per thing we must tell a candidate. dedupe_key makes "notify once" structural. */
export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  applicantId: uuid('applicant_id').notNull(),
  kind: text('kind').notNull(),           // result | admit_reissued
  text: text('text').notNull(),
  priority: integer('priority').notNull(),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  status: text('status').notNull(),       // scheduled | dispatched | delivered | unreached
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (t) => [index('due_notifications').on(t.dueAt).where(sql`status = 'scheduled'`)]);

/**
 * Invariant 9: at most one delivery per (notification, channel). The delivery id
 * is the vendor's client reference, and the vendors are idempotent on it, so a
 * retry after a timeout can never produce a second message on that channel.
 */
export const deliveries = pgTable('deliveries', {
  id: uuid('id').primaryKey(),
  notificationId: uuid('notification_id').notNull().references(() => notifications.id),
  channel: text('channel').notNull(),     // sms | whatsapp
  status: text('status').notNull(),       // queued | sent | delivered | failed
  vendorId: text('vendor_id'),
  queuedAt: timestamp('queued_at', { withTimezone: true }).notNull(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  lastError: text('last_error'),
}, (t) => [
  uniqueIndex('one_delivery_per_channel').on(t.notificationId, t.channel),
  index('sent_awaiting_receipt').on(t.sentAt).where(sql`status = 'sent'`),
]);

export const departmentEndpoints = pgTable('department_endpoints', {
  departmentId: text('department_id').primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  secret: text('secret').notNull(),
});

/** Per-department ordered feed. Retried with back-off for days; also readable by pull (catch-up). */
export const departmentFeed = pgTable('department_feed', {
  id: uuid('id').primaryKey(),
  departmentId: text('department_id').notNull(),
  seq: integer('seq').notNull(),
  sourceEventId: uuid('source_event_id').notNull(),
  type: text('type').notNull(),
  payload: jsonb('payload').notNull(),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  status: text('status').notNull(),       // pending | delivered
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  lastError: text('last_error'),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('feed_seq').on(t.departmentId, t.seq),
  uniqueIndex('feed_source').on(t.departmentId, t.sourceEventId),
]);

export const alerts = pgTable('alerts', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  eventId: uuid('event_id').notNull().unique(),
  code: text('code').notNull(),
  severity: text('severity').notNull(),
  source: text('source').notNull(),
  ref: text('ref').notNull(),
  message: text('message').notNull(),
  raisedAt: timestamp('raised_at', { withTimezone: true }).notNull(),
});

/** When each result revision goes live (from ResultRevisionSealed): result notifications are due then, not earlier. */
export const revisionDue = pgTable('revision_due', {
  revision: integer('revision').primaryKey(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
});
