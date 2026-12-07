CREATE TABLE "admit_status" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"card_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"state" text NOT NULL,
	"priority" text NOT NULL,
	"object_key" text,
	"summary" jsonb,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identities" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"application_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"roll_no" text
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "keys" (
	"key_id" uuid PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kv" (
	"k" text PRIMARY KEY NOT NULL,
	"v" jsonb NOT NULL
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
CREATE TABLE "provisional_scores" (
	"applicant_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"data" jsonb NOT NULL,
	CONSTRAINT "provisional_scores_applicant_id_key_id_pk" PRIMARY KEY("applicant_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "qr_tokens" (
	"token" text PRIMARY KEY NOT NULL,
	"card_id" uuid,
	"applicant_id" uuid,
	"valid" boolean NOT NULL,
	"reason" text,
	"summary" jsonb
);
--> statement-breakpoint
CREATE TABLE "results" (
	"revision" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"data" jsonb NOT NULL,
	CONSTRAINT "results_revision_applicant_id_pk" PRIMARY KEY("revision","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"number" integer PRIMARY KEY NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"previous" integer,
	"total" integer NOT NULL,
	"chunks" integer NOT NULL,
	"merit_hash" text NOT NULL,
	"normalisation" jsonb NOT NULL,
	"key_versions" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "staged_chunks" (
	"revision" integer NOT NULL,
	"chunk" integer NOT NULL,
	CONSTRAINT "staged_chunks_revision_chunk_pk" PRIMARY KEY("revision","chunk")
);
--> statement-breakpoint
CREATE INDEX "identities_roll" ON "identities" USING btree ("roll_no");--> statement-breakpoint
CREATE INDEX "identities_appno" ON "identities" USING btree ("application_no");--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "results_roll" ON "results" USING btree ("roll_no","revision");