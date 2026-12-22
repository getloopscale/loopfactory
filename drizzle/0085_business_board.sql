CREATE TABLE "business_request" (
	"id" serial PRIMARY KEY NOT NULL,
	"submission_id" text NOT NULL,
	"repository" text NOT NULL,
	"issue_number" integer,
	"person_id" integer,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"digest" text NOT NULL,
	"url" text,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_answer" (
	"id" serial PRIMARY KEY NOT NULL,
	"question_id" integer NOT NULL,
	"comment_id" text,
	"posting_at" timestamp with time zone,
	"first_posting_at" timestamp with time zone,
	"actor" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_priority" (
	"id" serial PRIMARY KEY NOT NULL,
	"repository" text NOT NULL,
	"issue_number" integer NOT NULL,
	"priority" integer,
	"actor" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "request_answer" ADD CONSTRAINT "request_answer_question_id_question_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."question"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "business_request_submission" ON "business_request" USING btree ("submission_id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_request_issue" ON "business_request" USING btree ("repository","issue_number");--> statement-breakpoint
CREATE INDEX "business_request_person" ON "business_request" USING btree ("person_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "request_answer_question" ON "request_answer" USING btree ("question_id");--> statement-breakpoint
CREATE UNIQUE INDEX "request_priority_issue" ON "request_priority" USING btree ("repository","issue_number");