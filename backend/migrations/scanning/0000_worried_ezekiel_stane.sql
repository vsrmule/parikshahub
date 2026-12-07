CREATE TABLE "attendance" (
	"roll_no" text PRIMARY KEY NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"present" boolean NOT NULL,
	"recorded_at" timestamp (3) with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attendance_closures" (
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_closures_centre_id_shift_pk" PRIMARY KEY("centre_id","shift")
);
--> statement-breakpoint
CREATE TABLE "batch_items" (
	"batch_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"duplicate" boolean NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "batch_items_batch_id_sheet_id_pk" PRIMARY KEY("batch_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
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
CREATE TABLE "review_tasks" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"ambiguous" jsonb NOT NULL,
	"status" text NOT NULL,
	"claimed_by" text,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "roster" (
	"roll_no" text PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"assigned_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"first_batch_id" text NOT NULL,
	"roll_no" text,
	"shift" integer,
	"status" text NOT NULL,
	"flag_reason" text,
	"answers" text,
	"read_by" text,
	"receipts" integer DEFAULT 1 NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "shift_closures" (
	"shift" integer PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"closed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upload_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"expected" integer NOT NULL,
	"received" integer DEFAULT 0 NOT NULL,
	"duplicates" integer DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "open_reviews" ON "review_tasks" USING btree ("created_at") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "roster_centre" ON "roster" USING btree ("centre_id","shift");--> statement-breakpoint
CREATE INDEX "sheets_by_roll" ON "sheets" USING btree ("roll_no");--> statement-breakpoint
CREATE INDEX "sheets_by_status" ON "sheets" USING btree ("status","shift");