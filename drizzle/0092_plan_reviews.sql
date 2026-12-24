-- Some installations already have this column and constraint from a later revision of 0091.
ALTER TABLE "business_review" ADD COLUMN IF NOT EXISTS "plan_id" integer
  CONSTRAINT "business_review_plan_id_plan_id_fk" REFERENCES "public"."plan"("id");
