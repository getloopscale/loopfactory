CREATE TABLE "overlay_adjustment" (
	"id" serial PRIMARY KEY NOT NULL,
	"repository_id" integer NOT NULL,
	"proposal" jsonb NOT NULL,
	"state" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"decision" text,
	"before" jsonb,
	"after" jsonb,
	"revision_id" integer,
	"receipt" text,
	CONSTRAINT "overlay_adjustment_revision_id_unique" UNIQUE("revision_id")
);
--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD CONSTRAINT "overlay_adjustment_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overlay_adjustment" ADD CONSTRAINT "overlay_adjustment_revision_id_configuration_revision_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."configuration_revision"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "overlay_history" ON "overlay_adjustment" USING btree ("repository_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "overlay_measuring" ON "overlay_adjustment" USING btree ("repository_id") WHERE "overlay_adjustment"."state" = 'applied';