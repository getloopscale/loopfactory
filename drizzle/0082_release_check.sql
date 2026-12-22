-- The page that shows a release used on staging was called dogfooding, a word the owner should not need to know.
-- It is a release check now, in the panel and in the code, so its tables, their keys and indexes, the claim its
-- findings are filed by and a job still waiting for a worker take the new name.
ALTER TABLE "dogfood_round" RENAME TO "release_check_round";
--> statement-breakpoint
ALTER TABLE "dogfood_journey" RENAME TO "release_check_journey";
--> statement-breakpoint
ALTER TABLE "dogfood_finding" RENAME TO "release_check_finding";
--> statement-breakpoint
ALTER TABLE "dogfood_shot" RENAME TO "release_check_shot";
--> statement-breakpoint
ALTER SEQUENCE "dogfood_round_id_seq" RENAME TO "release_check_round_id_seq";
--> statement-breakpoint
ALTER INDEX "dogfood_round_pkey" RENAME TO "release_check_round_pkey";
--> statement-breakpoint
ALTER SEQUENCE "dogfood_journey_id_seq" RENAME TO "release_check_journey_id_seq";
--> statement-breakpoint
ALTER INDEX "dogfood_journey_pkey" RENAME TO "release_check_journey_pkey";
--> statement-breakpoint
ALTER SEQUENCE "dogfood_finding_id_seq" RENAME TO "release_check_finding_id_seq";
--> statement-breakpoint
ALTER INDEX "dogfood_finding_pkey" RENAME TO "release_check_finding_pkey";
--> statement-breakpoint
ALTER SEQUENCE "dogfood_shot_id_seq" RENAME TO "release_check_shot_id_seq";
--> statement-breakpoint
ALTER INDEX "dogfood_shot_pkey" RENAME TO "release_check_shot_pkey";
--> statement-breakpoint
ALTER INDEX "dogfood_finding_round" RENAME TO "release_check_finding_round";
--> statement-breakpoint
ALTER INDEX "dogfood_finding_signature" RENAME TO "release_check_finding_signature";
--> statement-breakpoint
ALTER INDEX "dogfood_journey_round_journey" RENAME TO "release_check_journey_round_journey";
--> statement-breakpoint
ALTER INDEX "dogfood_round_one_running" RENAME TO "release_check_round_one_running";
--> statement-breakpoint
ALTER INDEX "dogfood_round_repository_tag" RENAME TO "release_check_round_repository_tag";
--> statement-breakpoint
ALTER INDEX "dogfood_shot_round" RENAME TO "release_check_shot_round";
--> statement-breakpoint
ALTER TABLE "release_check_finding" RENAME CONSTRAINT "dogfood_finding_round_id_dogfood_round_id_fk" TO "release_check_finding_round_id_release_check_round_id_fk";
--> statement-breakpoint
ALTER TABLE "release_check_finding" RENAME CONSTRAINT "dogfood_finding_checked_round_id_dogfood_round_id_fk" TO "release_check_finding_checked_round_id_release_check_round_id_fk";
--> statement-breakpoint
ALTER TABLE "release_check_journey" RENAME CONSTRAINT "dogfood_journey_round_id_dogfood_round_id_fk" TO "release_check_journey_round_id_release_check_round_id_fk";
--> statement-breakpoint
ALTER TABLE "release_check_shot" RENAME CONSTRAINT "dogfood_shot_round_id_dogfood_round_id_fk" TO "release_check_shot_round_id_release_check_round_id_fk";
--> statement-breakpoint
UPDATE "release_check_finding" SET "signature" = 'release-check:' || substr("signature", 9) WHERE "signature" LIKE 'dog' || 'food:%';
--> statement-breakpoint
UPDATE "failure_signature" SET "signature" = 'release-check:' || substr("signature", 9) WHERE "signature" LIKE 'dog' || 'food:%';
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('loopzero_jobs') IS NOT NULL THEN
    UPDATE "loopzero_jobs" SET "name" = 'release-check-round' WHERE "name" = 'dog' || 'food-round' AND "completed_at" IS NULL;
  END IF;
END $$;
