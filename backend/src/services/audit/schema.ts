import { pgTable, uuid, text, integer, timestamp, jsonb, bigserial, index } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../shared/schema-common.js';

/** Append-only archive of every event on the broker: the platform's history. */
export const events = pgTable('events', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull().unique(),
  type: text('type').notNull(),
  version: integer('version').notNull(),
  key: text('key').notNull(),
  producer: text('producer').notNull(),
  traceId: text('trace_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true, precision: 3 }).notNull(),
  payload: jsonb('payload').notNull(),
}, (t) => [index('events_type').on(t.type, t.seq), index('events_trace').on(t.traceId)]);
