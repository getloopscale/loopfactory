CREATE TABLE "configuration_watch" (
	"id" serial PRIMARY KEY NOT NULL,
	"task_id" integer NOT NULL,
	"repository" text NOT NULL,
	"issue_number" integer NOT NULL,
	"sha" text NOT NULL,
	"pull_request_number" integer NOT NULL,
	"integrated_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'watching' NOT NULL,
	"indicator" text,
	"revert_url" text,
	"detail" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "configuration_watch_commit" UNIQUE("repository","sha")
);
--> statement-breakpoint
ALTER TABLE "configuration_watch" ADD CONSTRAINT "configuration_watch_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;