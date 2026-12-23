ALTER TABLE "release_check_round" ADD COLUMN "exploration_answered" boolean;--> statement-breakpoint
ALTER TABLE "self_deploy_attempt" ADD COLUMN "publication_baseline" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "self_deploy_attempt" ADD COLUMN "drained_attempt_id" integer;--> statement-breakpoint
ALTER TABLE "self_deploy_attempt" ADD CONSTRAINT "self_deploy_attempt_drained_attempt_id_unique" UNIQUE("drained_attempt_id");