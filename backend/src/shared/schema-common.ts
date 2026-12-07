import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, jsonb, timestamp, bigserial, primaryKey, index } from 'drizzle-orm/pg-core';

/**
 * Transactional outbox: a service writes its state change and the outbox row
 * in ONE transaction; a relay publishes rows to the broker afterwards. State
 * and announced events can never disagree, even if the process dies between
 * commit and publish (the relay simply publishes on restart).
 * Rows are kept after publishing: they are the service's own event history.
 * `destination` = 'event' for the topic exchange, or a job queue name.
 */
export const outbox = pgTable('outbox', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull().unique(),
  destination: text('destination').notNull().default('event'),
  priority: integer('priority').notNull().default(0),
  type: text('type').notNull(),
  version: integer('version').notNull(),
  key: text('key').notNull(),
  payload: jsonb('payload').notNull(),
  traceId: text('trace_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
}, (t) => [index('outbox_unpublished').on(t.seq).where(sql`published_at IS NULL`)]);

/** Inbox: (consumer, event id) recorded in the same transaction as the handler's effects. */
export const inbox = pgTable('inbox', {
  consumer: text('consumer').notNull(),
  eventId: uuid('event_id').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.consumer, t.eventId] })]);
