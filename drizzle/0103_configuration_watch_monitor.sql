CREATE TABLE "configuration_watch_monitor" (
	"watch_id" integer PRIMARY KEY NOT NULL,
	"monitor_id" text,
	"sealed_secret" text NOT NULL,
	"window_size" integer NOT NULL,
	"breach_count" integer NOT NULL,
	"rate_threshold" real NOT NULL,
	"baseline_rate" real NOT NULL,
	"baseline_outcomes" integer NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "configuration_watch_monitor_monitor_id_unique" UNIQUE("monitor_id")
);
--> statement-breakpoint
CREATE TABLE "monitor_delivery" (
	"webhook_id" text PRIMARY KEY NOT NULL,
	"monitor_id" text NOT NULL,
	"watch_id" integer NOT NULL,
	"outcome" text NOT NULL,
	"detail" text,
	"sent_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "configuration_watch_monitor" ADD CONSTRAINT "configuration_watch_monitor_watch_id_configuration_watch_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."configuration_watch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_delivery" ADD CONSTRAINT "monitor_delivery_watch_id_configuration_watch_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."configuration_watch"("id") ON DELETE cascade ON UPDATE no action;