CREATE TABLE "self_deploy" (
	"id" serial PRIMARY KEY NOT NULL,
	"tag" text,
	"sha" text,
	"before_sha" text,
	"after_sha" text,
	"mode" text NOT NULL,
	"outcome" text NOT NULL,
	"code" text,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "self_deploy_one_started" ON "self_deploy" USING btree ("outcome") WHERE "self_deploy"."outcome" = 'started';--> statement-breakpoint
CREATE UNIQUE INDEX "self_deploy_one_attempt_per_tag" ON "self_deploy" USING btree ("tag") WHERE "self_deploy"."outcome" in ('started', 'deployed', 'rolled_back', 'failed');