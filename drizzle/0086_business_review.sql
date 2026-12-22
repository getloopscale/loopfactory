CREATE TABLE "request_review" (
	"id" serial PRIMARY KEY NOT NULL,
	"task_id" integer NOT NULL,
	"outcome" text NOT NULL,
	"actor" text NOT NULL,
	"versions" jsonb NOT NULL,
	"follow_up_request_id" integer,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "business_request" ADD COLUMN "follow_up_of" integer;--> statement-breakpoint
ALTER TABLE "business_request" ADD COLUMN "opened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "request_review" ADD CONSTRAINT "request_review_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_review" ADD CONSTRAINT "request_review_follow_up_request_id_business_request_id_fk" FOREIGN KEY ("follow_up_request_id") REFERENCES "public"."business_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "request_review_accepted" ON "request_review" USING btree ("task_id") WHERE "request_review"."outcome" = 'accepted';--> statement-breakpoint
CREATE UNIQUE INDEX "request_review_follow_up" ON "request_review" USING btree ("follow_up_request_id");--> statement-breakpoint
CREATE INDEX "request_review_task" ON "request_review" USING btree ("task_id","id");--> statement-breakpoint
ALTER TABLE "business_request" ADD CONSTRAINT "business_request_follow_up_of_task_id_fk" FOREIGN KEY ("follow_up_of") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_request_follow_up" ON "business_request" USING btree ("follow_up_of","id");