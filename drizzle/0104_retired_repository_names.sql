-- The playground moved to `getloopscale/loopfactory-playground` on 2026-12-28. Every column that keeps a repository's
-- full name takes the new one, as `0081` did for the factory's own repository. The old name is written in pieces so
-- that `git grep` finds it only where history keeps it. The copies the evaluations cloned from `loopscale-evals`
-- are gone with that organization, so their repositories leave the panel; records of past work keep their names.
UPDATE "repository" SET "full_name" = 'getloopscale/loopfactory-playground' WHERE "full_name" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "business_request" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "code_session" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "configuration_watch" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "external_review" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "failure_signature" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "improver_decision" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "ingress" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "knowledge_curation" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "knowledge_gap" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "knowledge_note" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "line_incident" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "metric_point" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "metric_signal" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "plan" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "promotion_finding" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "promotion_wait" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "publication" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "pull_request_ci_cooldown" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "release_check_round" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "release_wait" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "request_priority" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "review_pattern" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "task" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "watch" SET "repository" = 'getloopscale/loopfactory-playground' WHERE "repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "external_review" SET "head_repository" = 'getloopscale/loopfactory-playground' WHERE "head_repository" = ('paulohenriquevn/' || 'aifactory' || '-playground');
--> statement-breakpoint
UPDATE "task" SET "display_identifier" = 'getloopscale/loopfactory-playground' || substr("display_identifier", length('paulohenriquevn/' || 'aifactory' || '-playground') + 1)
  WHERE "display_identifier" LIKE ('paulohenriquevn/' || 'aifactory' || '-playground' || '#%');
--> statement-breakpoint
UPDATE "setting" SET "key" = replace("key", 'paulohenriquevn/' || 'aifactory' || '-playground', 'getloopscale/loopfactory-playground') WHERE position(('paulohenriquevn/' || 'aifactory' || '-playground') in "key") > 0;
--> statement-breakpoint
UPDATE "setting" SET "value" = replace("value", 'paulohenriquevn/' || 'aifactory' || '-playground', 'getloopscale/loopfactory-playground'), "updated_at" = now() WHERE position(('paulohenriquevn/' || 'aifactory' || '-playground') in "value") > 0;
--> statement-breakpoint
DELETE FROM "repository" WHERE "full_name" LIKE 'loopscale-evals/%';
