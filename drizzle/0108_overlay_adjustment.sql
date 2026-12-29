-- Every change to a repository's overlay is a row (#1729): who proposed it, what, why, the evidence, its mode and
-- its state, with the reason when it was refused and the overlay revision applying it wrote.
CREATE TABLE "overlay_adjustment" (
	"id" serial PRIMARY KEY NOT NULL,
	"repository_id" integer NOT NULL,
	"proposed_by" jsonb NOT NULL,
	"change" jsonb NOT NULL,
	"reason" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"mode" text NOT NULL,
	"state" text NOT NULL,
	"refusal" text,
	"refusal_detail" text,
	"revision_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD CONSTRAINT "overlay_adjustment_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD CONSTRAINT "overlay_adjustment_revision_id_configuration_revision_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."configuration_revision"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "overlay_adjustment_repository" ON "overlay_adjustment" USING btree ("repository_id","id");