-- The one run of each native evaluator over the passes that already have a truth (#1754): one row per evaluator
-- name, so a restart or the next pass never asks LoopTrace to spend the judge again.
CREATE TABLE "scorer_looptrace_run" (
	"id" serial PRIMARY KEY NOT NULL,
	"scorer" text NOT NULL,
	"judge_model" text NOT NULL,
	"fingerprint" text NOT NULL,
	"evaluator_name" text NOT NULL,
	"evaluator_id" text NOT NULL,
	"state" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"from_at" timestamp with time zone NOT NULL,
	"to_at" timestamp with time zone NOT NULL,
	"through_run_id" integer,
	"asked" integer DEFAULT 0 NOT NULL,
	"job_id" text,
	"total" integer,
	"written" integer,
	"skipped" integer,
	"truncated" boolean,
	"retry_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scorer_looptrace_run_evaluator_name_unique" UNIQUE("evaluator_name")
);
