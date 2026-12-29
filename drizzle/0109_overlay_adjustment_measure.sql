-- An applied adjustment is measured on its repository (#1730): when it was applied, the reason it was kept, undone
-- or not decided, and what the last measure read. Rows already applied start their window at their last update.
ALTER TABLE "overlay_adjustment" ADD COLUMN "applied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD COLUMN "measure_reason" text;--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD COLUMN "measure" jsonb;--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD COLUMN "measured_at" timestamp with time zone;--> statement-breakpoint
UPDATE "overlay_adjustment" SET "applied_at" = "updated_at" WHERE "state" = 'applied';
