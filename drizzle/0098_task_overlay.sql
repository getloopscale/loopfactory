CREATE TABLE "task_overlay" (
	"task_id" integer PRIMARY KEY NOT NULL,
	"adjustment_ids" integer[],
	"first_read" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "task_overlay" ADD CONSTRAINT "task_overlay_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Prior to overlays a builder pass used the unadjusted settings. Never infer
-- exposure from queue time or backfill work after a project started adjusting.
INSERT INTO task_overlay (task_id, adjustment_ids, first_read)
SELECT t.id, '{}', min(r.at)
FROM task t JOIN agent_run r ON r.task_id = t.id AND NOT r.conversation
WHERE NOT EXISTS (
  SELECT 1 FROM overlay_adjustment a JOIN repository p ON p.id = a.repository_id
  WHERE lower(p.full_name) = lower(t.repository) AND a.applied_at IS NOT NULL
)
GROUP BY t.id;
