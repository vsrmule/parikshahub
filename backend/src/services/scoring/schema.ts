import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, boolean, date, timestamp, jsonb, numeric, primaryKey, index, uniqueIndex } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../shared/schema-common.js';

export const candidates = pgTable('candidates', {
  applicantId: uuid('applicant_id').primaryKey(),
  applicationNo: text('application_no').notNull(),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  deptPrefs: text('dept_prefs').array().notNull(),
  rollNo: text('roll_no'),
  shift: integer('shift'),
});

/** Scoring's view of each sheet (from scanning events). Only `scoreable` sheets count. */
export const sheets = pgTable('sheets', {
  sheetId: text('sheet_id').primaryKey(),
  applicantId: uuid('applicant_id'),
  rollNo: text('roll_no'),
  shift: integer('shift'),
  answers: text('answers'),
  imageKey: text('image_key'),
  sha256: text('sha256'),
  readBy: text('read_by'),
  scoreable: boolean('scoreable').notNull(),
  flagReason: text('flag_reason'),
  updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 }).notNull(),
}, (t) => [index('scoring_sheets_shift').on(t.shift).where(sql`scoreable`)]);

/** Answer keys are versioned data. A key version is immutable once published. */
export const answerKeys = pgTable('answer_keys', {
  id: uuid('id').primaryKey(),
  shift: integer('shift').notNull(),
  version: integer('version').notNull(),
  stage: text('stage').notNull(),          // provisional | final
  questions: jsonb('questions').notNull(), // KeyQuestion[150]
  reason: text('reason').notNull(),
  changes: jsonb('changes').notNull(),     // per changed question: { q, from, to, note }
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  objectionDeadline: timestamp('objection_deadline', { withTimezone: true }),
}, (t) => [uniqueIndex('key_version').on(t.shift, t.version)]);

export const objections = pgTable('objections', {
  id: uuid('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  shift: integer('shift').notNull(),
  questionNo: integer('question_no').notNull(),
  claimedAnswer: text('claimed_answer').notNull(),
  reason: text('reason').notNull(),
  status: text('status').notNull(),   // pending | upheld | rejected
  decidedByKey: uuid('decided_by_key'),
}, (t) => [index('objections_q').on(t.shift, t.questionNo)]);

/** Invariant 4/5: one score per (sheet, key version), ever. Re-delivery cannot score twice. */
export const sheetScores = pgTable('sheet_scores', {
  sheetId: text('sheet_id').notNull(),
  keyId: uuid('key_id').notNull().references(() => answerKeys.id),
  applicantId: uuid('applicant_id').notNull(),
  shift: integer('shift').notNull(),
  answersSha: text('answers_sha').notNull(),
  correct: integer('correct').notNull(),
  wrong: integer('wrong').notNull(),
  blank: integer('blank').notNull(),
  dropped: integer('dropped').notNull(),
  quarters: integer('quarters').notNull(),
  outcomes: text('outcomes').notNull(),
  scoredAt: timestamp('scored_at', { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.sheetId, t.keyId] }), index('scores_by_key').on(t.keyId)]);

export const departments = pgTable('departments', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  vacancies: integer('vacancies').notNull(),
});

/** Normalisation versions are data: the exact parameters used, and why. */
export const normalisations = pgTable('normalisations', {
  id: uuid('id').primaryKey(),
  number: integer('number').notNull().unique(),
  keyIds: jsonb('key_ids').notNull(),     // { "1": keyId, ... }
  params: jsonb('params').notNull(),      // NormParams
  computed: jsonb('computed').notNull(),  // what the formula gave (params may override it, with reason)
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const resultRevisions = pgTable('result_revisions', {
  number: integer('number').primaryKey(),
  status: text('status').notNull(),       // requested | sealed | blocked | cancelled
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  normalisationOverride: jsonb('normalisation_override'),
  normalisationId: uuid('normalisation_id'),
  keyIds: jsonb('key_ids'),
  meritHash: text('merit_hash'),
  ranked: integer('ranked'),
  total: integer('total'),
  blockedReason: text('blocked_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  sealedAt: timestamp('sealed_at', { withTimezone: true }),
});

/** The merit list of a revision. Deletable: it is rebuilt from scores + key + normalisation versions. */
export const results = pgTable('results', {
  revision: integer('revision').notNull(),
  applicantId: uuid('applicant_id').notNull(),
  rollNo: text('roll_no').notNull(),
  shift: integer('shift').notNull(),
  status: text('status').notNull(),        // ranked | absent | not_scored
  sheetId: text('sheet_id'),
  keyId: uuid('key_id'),
  normalisationId: uuid('normalisation_id'),
  quarters: integer('quarters'),
  correct: integer('correct'),
  wrong: integer('wrong'),
  blank: integer('blank'),
  dropped: integer('dropped'),
  normalised: numeric('normalised', { precision: 9, scale: 2 }),
  rank: integer('rank'),
  selectedDept: text('selected_dept'),
}, (t) => [primaryKey({ columns: [t.revision, t.applicantId] }), index('results_rank').on(t.revision, t.rank)]);

/** Latest "scanning complete" signal per shift (from scanning's ShiftScanClosed). */
export const scanClosures = pgTable('scan_closures', {
  shift: integer('shift').primaryKey(),
  version: integer('version').notNull(),
  fingerprint: text('fingerprint').notNull(),
  scoreable: integer('scoreable').notNull(),
});
