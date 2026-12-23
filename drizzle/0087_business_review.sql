CREATE TABLE "business_review" (
	"id" serial PRIMARY KEY NOT NULL,
	"task_id" integer NOT NULL,
	"actor" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"action" text NOT NULL,
	"note" text,
	"submission_id" text,
	"claimed_at" timestamp with time zone,
	"title" text,
	"person_id" integer,
	"linked_issue_number" integer,
	"issue_number" integer,
	CONSTRAINT "business_review_submission_id_unique" UNIQUE("submission_id")
);
--> statement-breakpoint
ALTER TABLE "business_review" ADD CONSTRAINT "business_review_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_review_task" ON "business_review" USING btree ("task_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_review_pending" ON "business_review" USING btree ("task_id") WHERE "business_review"."action" = 'changes' and "business_review"."issue_number" is null;