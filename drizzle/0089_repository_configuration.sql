CREATE TABLE "configuration_revision" (
	"id" serial PRIMARY KEY NOT NULL,
	"repository_id" integer NOT NULL,
	"section" text NOT NULL,
	"value" jsonb NOT NULL,
	"state" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"fingerprint" text
);
--> statement-breakpoint
ALTER TABLE "configuration_revision" ADD CONSTRAINT "configuration_revision_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "configuration_history" ON "configuration_revision" USING btree ("repository_id","section","id");--> statement-breakpoint
CREATE UNIQUE INDEX "configuration_active" ON "configuration_revision" USING btree ("repository_id","section") WHERE "configuration_revision"."state" = 'active';