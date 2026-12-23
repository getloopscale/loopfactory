CREATE TABLE "scorer_calibration" (
	"id" serial PRIMARY KEY NOT NULL,
	"scorer" text NOT NULL,
	"judge_model" text NOT NULL,
	"fingerprint" text NOT NULL,
	"requested_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scorer_calibration_label" (
	"id" serial PRIMARY KEY NOT NULL,
	"run_id" integer NOT NULL,
	"scorer" text NOT NULL,
	"label" text NOT NULL,
	"labelled_by" text NOT NULL,
	"labelled_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scorer_calibration_result" (
	"id" serial PRIMARY KEY NOT NULL,
	"calibration_id" integer NOT NULL,
	"run_id" integer NOT NULL,
	"role" text NOT NULL,
	"human_label" text NOT NULL,
	"outcome" text,
	"judge_label" text,
	"reason" text,
	"cost_usd" real,
	"judged_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "scorer_verdict" ADD COLUMN "fingerprint" text;--> statement-breakpoint
ALTER TABLE "scorer_calibration_label" ADD CONSTRAINT "scorer_calibration_label_run_id_agent_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scorer_calibration_result" ADD CONSTRAINT "scorer_calibration_result_calibration_id_scorer_calibration_id_fk" FOREIGN KEY ("calibration_id") REFERENCES "public"."scorer_calibration"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scorer_calibration_result" ADD CONSTRAINT "scorer_calibration_result_run_id_agent_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scorer_calibration_scorer" ON "scorer_calibration" USING btree ("scorer","id");--> statement-breakpoint
CREATE UNIQUE INDEX "scorer_calibration_label_run_scorer" ON "scorer_calibration_label" USING btree ("run_id","scorer");--> statement-breakpoint
CREATE UNIQUE INDEX "scorer_calibration_result_entry" ON "scorer_calibration_result" USING btree ("calibration_id","run_id");