import { pgTable, uuid, text, integer, boolean, date, timestamp, jsonb, primaryKey, index } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../shared/schema-common.js';

/**
 * Read model. Every table here is a projection of events and can be dropped
 * and rebuilt from the event archive (POST /admin/read-model/rebuild).
 */
export const identities = pgTable('identities', {
  applicantId: uuid('applicant_id').primaryKey(),
  applicationNo: text('application_no').notNull(),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  rollNo: text('roll_no'),
}, (t) => [index('identities_roll').on(t.rollNo), index('identities_appno').on(t.applicationNo)]);

export const revisions = pgTable('revisions', {
  number: integer('number').primaryKey(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  previous: integer('previous'),
  total: integer('total').notNull(),
  chunks: integer('chunks').notNull(),
  meritHash: text('merit_hash').notNull(),
  normalisation: jsonb('normalisation').notNull(),
  keyVersions: jsonb('key_versions').notNull(),
});

export const stagedChunks = pgTable('staged_chunks', {
  revision: integer('revision').notNull(),
  chunk: integer('chunk').notNull(),
}, (t) => [primaryKey({ columns: [t.revision, t.chunk] })]);

export const results = pgTable('results', {
  revision: integer('revision').notNull(),
  applicantId: uuid('applicant_id').notNull(),
  rollNo: text('roll_no').notNull(),
  data: jsonb('data').notNull(),
}, (t) => [primaryKey({ columns: [t.revision, t.applicantId] }), index('results_roll').on(t.rollNo, t.revision)]);

export const admitStatus = pgTable('admit_status', {
  applicantId: uuid('applicant_id').primaryKey(),
  cardId: uuid('card_id').notNull(),
  version: integer('version').notNull(),
  state: text('state').notNull(),  // queued | ready
  priority: text('priority').notNull(),
  objectKey: text('object_key'),
  summary: jsonb('summary'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

export const qrTokens = pgTable('qr_tokens', {
  token: text('token').primaryKey(),
  cardId: uuid('card_id'),
  applicantId: uuid('applicant_id'),
  valid: boolean('valid').notNull(),
  reason: text('reason'),
  summary: jsonb('summary'),
});

export const keys = pgTable('keys', {
  keyId: uuid('key_id').primaryKey(),
  shift: integer('shift').notNull(),
  version: integer('version').notNull(),
  stage: text('stage').notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
});

export const provisionalScores = pgTable('provisional_scores', {
  applicantId: uuid('applicant_id').notNull(),
  keyId: uuid('key_id').notNull(),
  data: jsonb('data').notNull(),
}, (t) => [primaryKey({ columns: [t.applicantId, t.keyId] })]);

export const kv = pgTable('kv', {
  k: text('k').primaryKey(),
  v: jsonb('v').notNull(),
});
