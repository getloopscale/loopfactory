-- A pass that resumed a Claude Code session recorded the session's running total as its own cost (#1783): `claude -p
-- --resume` reports in `total_cost_usd` what the session cost so far. From now on a pass records what it cost, and the
-- next pass of the session reads the session's earlier total as the sum of those costs, so every past row becomes its
-- own cost here: per session, in id order, the reported value minus the highest value an earlier row of the session
-- reported (the totals only grow), never below zero. Each task's cost goes down by what its rows lost.
WITH "reported" AS (
	SELECT
		"id",
		"task_id",
		"cost_usd",
		greatest(
			0,
			"cost_usd" - coalesce(
				max("cost_usd") OVER (
					PARTITION BY "session_id" ORDER BY "id" ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
				),
				0
			)
		) AS "own"
	FROM "agent_run"
	WHERE "harness" = 'claude-code' AND "session_id" IS NOT NULL AND "cost_usd" IS NOT NULL
),
"corrected" AS (
	UPDATE "agent_run" AS r
	SET "cost_usd" = "reported"."own"
	FROM "reported"
	WHERE r."id" = "reported"."id" AND "reported"."own" < "reported"."cost_usd"
	RETURNING r."task_id", "reported"."cost_usd" - "reported"."own" AS "excess"
)
UPDATE "task" AS t
SET "cost_usd" = greatest(0, t."cost_usd" - "lost"."excess")
FROM (
	SELECT "task_id", sum("excess") AS "excess"
	FROM "corrected"
	WHERE "task_id" IS NOT NULL
	GROUP BY "task_id"
) AS "lost"
WHERE t."id" = "lost"."task_id";
