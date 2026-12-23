ALTER TABLE "push_subscription" ADD COLUMN "person_id" integer;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD COLUMN "all_requests" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD CONSTRAINT "push_subscription_person_id_panel_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."panel_person"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_sent" ADD COLUMN "retry_at" timestamp with time zone;
