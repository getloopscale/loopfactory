CREATE TABLE "business_review" (
	"id" serial PRIMARY KEY NOT NULL,
	"task_id" integer NOT NULL,
	"actor" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"note" text,
	"title" text,
	"submission_id" text,
	"claimed_at" timestamp with time zone,
	"response_lost" boolean DEFAULT false NOT NULL,
	"request_id" integer
);
--> statement-breakpoint
ALTER TABLE "business_review" ADD CONSTRAINT "business_review_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_review" ADD CONSTRAINT "business_review_request_id_business_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."business_request"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_review_task" ON "business_review" USING btree ("task_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_review_submission" ON "business_review" USING btree ("submission_id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_review_request" ON "business_review" USING btree ("request_id");