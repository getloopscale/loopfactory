CREATE TABLE "self_deploy_attempt" (
	"id" serial PRIMARY KEY NOT NULL,
	"tag" text NOT NULL,
	"mode" text NOT NULL,
	"outcome" text NOT NULL,
	"reason" text NOT NULL,
	"commit_before" text,
	"commit_target" text NOT NULL,
	"commit_after" text,
	"migrated" boolean,
	"backup" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "self_deploy_attempt_tag" ON "self_deploy_attempt" USING btree ("tag","id");--> statement-breakpoint
CREATE UNIQUE INDEX "self_deploy_attempt_one_deploying" ON "self_deploy_attempt" USING btree ("outcome") WHERE "self_deploy_attempt"."outcome" = 'deploying';