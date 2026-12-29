-- A judge that answers with probabilities (the Decisions API, #1706) records the probability of the scorer's passing
-- labels and its own confidence with each verdict; a text judge's verdicts keep null.
ALTER TABLE "scorer_verdict" ADD COLUMN "pass_probability" real;--> statement-breakpoint
ALTER TABLE "scorer_verdict" ADD COLUMN "confidence" real;
