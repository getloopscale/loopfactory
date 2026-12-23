ALTER TABLE "plan" ALTER COLUMN "cost_usd" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "plan" ALTER COLUMN "cost_usd" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "business_request" ADD COLUMN "plan_id" integer;--> statement-breakpoint
ALTER TABLE "plan" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plan" ADD COLUMN "accepted_by" text;--> statement-breakpoint
ALTER TABLE "plan_item" ADD COLUMN "filing_id" text;--> statement-breakpoint
ALTER TABLE "business_request" ADD CONSTRAINT "business_request_plan_id_plan_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plan"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "business_request_plan" ON "business_request" USING btree ("plan_id");--> statement-breakpoint
INSERT INTO "business_request" ("plan_id", "submission_id", "repository", "kind", "title", "digest", "claimed_at", "created_at")
SELECT id, 'plan:' || id, repository, 'feature', left(goal, 200), 'plan:' || id, created_at, created_at
FROM "plan";
