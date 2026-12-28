CREATE TABLE "scorer_looptrace_calibration" (
	"id" serial PRIMARY KEY NOT NULL,
	"scorer" text NOT NULL,
	"judge_model" text NOT NULL,
	"fingerprint" text NOT NULL,
	"outcome" text NOT NULL,
	"reason" text NOT NULL,
	"from_at" timestamp with time zone NOT NULL,
	"to_at" timestamp with time zone NOT NULL,
	"evaluator_id" text,
	"looptrace_id" text,
	"judge_model_seen" text,
	"prompt_hash_seen" text,
	"n" integer,
	"abstained" integer,
	"agreement" real,
	"kappa" real,
	"kappa_standard_error" real,
	"false_pass_rate" real,
	"abstention_rate" real,
	"truncated" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "scorer_looptrace_calibration_scorer" ON "scorer_looptrace_calibration" USING btree ("scorer","id");