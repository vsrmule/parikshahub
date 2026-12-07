CREATE TABLE "answer_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"questions" jsonb NOT NULL,
	"reason" text NOT NULL,
	"changes" jsonb NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"objection_deadline" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"application_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"dept_prefs" text[] NOT NULL,
	"roll_no" text,
	"shift" integer
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"vacancies" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "normalisations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" integer NOT NULL,
	"key_ids" jsonb NOT NULL,
	"params" jsonb NOT NULL,
	"computed" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "normalisations_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question_no" integer NOT NULL,
	"claimed_answer" text NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"decided_by_key" uuid
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"destination" text DEFAULT 'event' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"trace_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"number" integer PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"normalisation_override" jsonb,
	"normalisation_id" uuid,
	"key_ids" jsonb,
	"merit_hash" text,
	"ranked" integer,
	"total" integer,
	"blocked_reason" text,
	"created_at" timestamp with time zone NOT NULL,
	"sealed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "results" (
	"revision" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"status" text NOT NULL,
	"sheet_id" text,
	"key_id" uuid,
	"normalisation_id" uuid,
	"quarters" integer,
	"correct" integer,
	"wrong" integer,
	"blank" integer,
	"dropped" integer,
	"normalised" numeric(9, 2),
	"rank" integer,
	"selected_dept" text,
	CONSTRAINT "results_revision_applicant_id_pk" PRIMARY KEY("revision","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "scan_closures" (
	"shift" integer PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"scoreable" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sheet_scores" (
	"sheet_id" text NOT NULL,
	"key_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"answers_sha" text NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"quarters" integer NOT NULL,
	"outcomes" text NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sheet_scores_sheet_id_key_id_pk" PRIMARY KEY("sheet_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"applicant_id" uuid,
	"roll_no" text,
	"shift" integer,
	"answers" text,
	"image_key" text,
	"sha256" text,
	"read_by" text,
	"scoreable" boolean NOT NULL,
	"flag_reason" text,
	"updated_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sheet_scores" ADD CONSTRAINT "sheet_scores_key_id_answer_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."answer_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "key_version" ON "answer_keys" USING btree ("shift","version");--> statement-breakpoint
CREATE INDEX "objections_q" ON "objections" USING btree ("shift","question_no");--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "results_rank" ON "results" USING btree ("revision","rank");--> statement-breakpoint
CREATE INDEX "scores_by_key" ON "sheet_scores" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX "scoring_sheets_shift" ON "sheets" USING btree ("shift") WHERE scoreable;