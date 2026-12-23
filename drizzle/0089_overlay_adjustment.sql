CREATE TABLE "overlay_adjustment" (
	"id" serial PRIMARY KEY NOT NULL,
	"repository_id" integer NOT NULL,
	"proposal" jsonb NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"state" text NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"decision" text,
	"baseline" jsonb,
	"measured" jsonb,
	"evaluation" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "overlay" jsonb;--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD CONSTRAINT "overlay_adjustment_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "overlay_repository_state" ON "overlay_adjustment" USING btree ("repository_id","state");