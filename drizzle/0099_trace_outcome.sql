CREATE TABLE "trace_outcome" (
	"run_id" integer NOT NULL,
	"outcome" text NOT NULL,
	"score" integer NOT NULL,
	"reason" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "trace_outcome_run_id_outcome_pk" PRIMARY KEY("run_id","outcome")
);
--> statement-breakpoint
ALTER TABLE "trace_outcome" ADD CONSTRAINT "trace_outcome_run_id_agent_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_run"("id") ON DELETE cascade ON UPDATE no action;