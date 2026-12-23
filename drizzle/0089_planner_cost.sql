ALTER TABLE "plan" ALTER COLUMN "cost_usd" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "plan" ALTER COLUMN "cost_usd" DROP NOT NULL;