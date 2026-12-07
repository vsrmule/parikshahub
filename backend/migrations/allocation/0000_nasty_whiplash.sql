CREATE TABLE "admit_cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"assignment_id" uuid NOT NULL,
	"photo_version" integer NOT NULL,
	"status" text NOT NULL,
	"priority" integer NOT NULL,
	"qr_token" text NOT NULL,
	"object_key" text,
	"reason" text NOT NULL,
	"enqueued_at" timestamp with time zone,
	"generated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text,
	"replaced_by" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "admit_cards_qr_token_unique" UNIQUE("qr_token")
);
--> statement-breakpoint
CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"algorithm_version" text NOT NULL,
	"input_hash" text,
	"output_hash" text,
	"matches_committed" boolean,
	"allocated" integer,
	"unallocated" integer,
	"outside_preference" integer,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"application_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"district_prefs" text[] NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe" boolean NOT NULL,
	"applied_at" timestamp (3) with time zone NOT NULL,
	"fee_ok" boolean DEFAULT false NOT NULL,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_release" (
	"id" integer PRIMARY KEY NOT NULL,
	"released_at" timestamp with time zone NOT NULL,
	"total" integer NOT NULL,
	"last_progress_ready" integer DEFAULT -1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor_seats" integer NOT NULL,
	"scribe_seats" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"cancelled_at" timestamp with time zone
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
CREATE TABLE "seat_assignments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe" boolean NOT NULL,
	"outside_preference" boolean NOT NULL,
	"run_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"superseded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "admit_cards" ADD CONSTRAINT "admit_cards_assignment_id_seat_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."seat_assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_assignments" ADD CONSTRAINT "seat_assignments_centre_id_centres_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centres"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "card_version" ON "admit_cards" USING btree ("applicant_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "one_current_card" ON "admit_cards" USING btree ("applicant_id") WHERE status IN ('pending','ready');--> statement-breakpoint
CREATE INDEX "pending_cards" ON "admit_cards" USING btree ("priority","created_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "one_active_seat_per_candidate" ON "seat_assignments" USING btree ("applicant_id") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "one_candidate_per_seat" ON "seat_assignments" USING btree ("centre_id","shift","seat_no") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "assignments_by_centre" ON "seat_assignments" USING btree ("centre_id","shift");