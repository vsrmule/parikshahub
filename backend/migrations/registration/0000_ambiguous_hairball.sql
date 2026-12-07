CREATE TABLE "applicants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"application_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"phone" text NOT NULL,
	"email" text NOT NULL,
	"category" text DEFAULT 'GEN' NOT NULL,
	"district_prefs" text[] NOT NULL,
	"dept_prefs" text[] NOT NULL,
	"ground_floor" boolean DEFAULT false NOT NULL,
	"scribe" boolean DEFAULT false NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"fee_status" text DEFAULT 'unpaid' NOT NULL,
	"fee_payment_id" uuid,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL,
	"password_hash" text NOT NULL,
	"roll_no" text,
	"shift" integer,
	CONSTRAINT "applicants_application_no_unique" UNIQUE("application_no")
);
--> statement-breakpoint
CREATE TABLE "gateway_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"gateway_ref" text NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "objection_windows" (
	"shift" integer PRIMARY KEY NOT NULL,
	"key_id" uuid NOT NULL,
	"opens_at" timestamp with time zone NOT NULL,
	"closes_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question_no" integer NOT NULL,
	"claimed_answer" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"payment_id" uuid,
	"created_at" timestamp with time zone NOT NULL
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
CREATE TABLE "payment_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"objection_id" uuid,
	"amount_paise" integer NOT NULL,
	"gateway_ref" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "payment_attempts_gateway_ref_unique" UNIQUE("gateway_ref")
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_refund_ref" text,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "refunds_payment_id_unique" UNIQUE("payment_id")
);
--> statement-breakpoint
ALTER TABLE "objections" ADD CONSTRAINT "objections_applicant_id_applicants_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."applicants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_applicant_id_applicants_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."applicants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_payment_attempts_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payment_attempts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_objection_per_question" ON "objections" USING btree ("applicant_id","shift","question_no");--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_fee_attempt" ON "payment_attempts" USING btree ("applicant_id") WHERE purpose = 'exam_fee' AND status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_objection_attempt" ON "payment_attempts" USING btree ("objection_id") WHERE purpose = 'objection' AND status = 'pending';--> statement-breakpoint
CREATE INDEX "pending_attempts" ON "payment_attempts" USING btree ("created_at") WHERE status = 'pending';