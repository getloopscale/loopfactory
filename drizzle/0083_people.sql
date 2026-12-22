CREATE TABLE "panel_person" (
	"id" serial PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"account" text NOT NULL,
	"label" text NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "panel_person_change" (
	"id" serial PRIMARY KEY NOT NULL,
	"person_id" integer NOT NULL,
	"action" text NOT NULL,
	"provider" text NOT NULL,
	"account" text NOT NULL,
	"role_before" text,
	"role_after" text,
	"actor" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "panel_person_account" ON "panel_person" USING btree ("provider","account");--> statement-breakpoint
CREATE INDEX "panel_person_change_person" ON "panel_person_change" USING btree ("person_id","id");