ALTER TABLE "business_review" ADD COLUMN "plan_id" integer;--> statement-breakpoint
ALTER TABLE "business_review" ADD CONSTRAINT "business_review_plan_id_plan_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plan"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_request" ADD COLUMN "plan_id" integer;--> statement-breakpoint
ALTER TABLE "plan" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plan_item" ADD COLUMN "filing_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "business_request" ADD CONSTRAINT "business_request_plan_id_plan_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plan"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "business_request_plan" ON "business_request" USING btree ("plan_id");--> statement-breakpoint
UPDATE plan SET confirmed_at = updated_at
WHERE status = 'created' OR EXISTS (SELECT 1 FROM plan_item WHERE plan_id = plan.id AND issue_number IS NOT NULL);
--> statement-breakpoint
INSERT INTO business_request (submission_id, repository, kind, title, digest, plan_id, created_at, claimed_at)
SELECT 'plan:' || id, repository, 'feature', left(split_part(goal, E'\n', 1), 200), 'plan:' || id, id, created_at, created_at FROM plan;
