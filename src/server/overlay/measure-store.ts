import { and, asc, desc, eq, inArray, lt, gte, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { decision, overlayAdjustment as adjustments, repository, task } from '../db/schema'
import { answeredByPerson } from '../panel/business-metrics'
import { byPerson } from '../metrics/history'
import { compare, summarize, WINDOW } from './measure'

/** Freeze the baseline at application. Count a task once even when it has several passes. */
export async function sample(db: Database, name: string, at: Date, before: boolean) {
  // Drizzle drops table qualifiers in single-table selections. Correlate each subquery
  // explicitly, otherwise its own id shadows the task id.
  const rows = await db
    .select({
      id: task.id,
      stage: task.stage,
      sentBack: sql<boolean>`exists(select 1 from stage_event e where e.task_id="task"."id" and e.stage='intake' and e.detail->>'decision'='request_changes' and e.detail->>'withdrawn' is distinct from 'true')`,
      red: sql<boolean>`exists(select 1 from evidence e where e.task_id="task"."id" and not e.passed)`,
      answers: sql<
        string | null
      >`(select string_agg(q.answered_by,',') from question q where q.task_id="task"."id" and q.answered_at is not null)`,
      handoff: sql<boolean>`exists(select 1 from stage_event e where e.task_id="task"."id" and e.stage='handoff')`,
      shipped: sql<boolean>`exists(select 1 from delivery d where d.task_id="task"."id" and d.kind='release' and d.actor<>'human')`,
      cost: sql<
        number | null
      >`(select case when count(*)=count(cost_usd) then sum(cost_usd::numeric)::float8 end from agent_run where task_id="task"."id")`,
    })
    .from(task)
    .where(
      and(
        sql`lower(${task.repository})=lower(${name})`,
        inArray(task.stage, ['released', 'failed', 'handoff']),
        before ? lt(task.createdAt, at) : gte(task.createdAt, at),
      ),
    )
    .orderBy(...[task.createdAt, task.id].map((col) => (before ? desc(col) : asc(col))))
    .limit(WINDOW)
  if (!rows.length) return summarize([])
  const decisions = await db
    .select()
    .from(decision)
    .where(
      inArray(
        decision.taskId,
        rows.map((r) => r.id),
      ),
    )
  const human = new Set(
    decisions.filter((d) => byPerson({ ...d, repository: name })).map((d) => d.taskId),
  )
  return summarize(
    rows.map((row) => ({
      ...row,
      autonomous:
        row.stage === 'released' &&
        row.shipped &&
        !row.handoff &&
        !answeredByPerson(row.answers) &&
        !human.has(row.id),
    })),
  )
}

export async function measureAdjustments(db: Database) {
  const pending = await db
    .select({ id: adjustments.id, repositoryId: adjustments.repositoryId })
    .from(adjustments)
    .where(eq(adjustments.state, 'applied'))
  for (const item of pending)
    await db.transaction(async (tx) => {
      const [repo] = await tx
        .select()
        .from(repository)
        .where(eq(repository.id, item.repositoryId))
        .for('update')
      const [row] = await tx
        .select()
        .from(adjustments)
        .where(and(eq(adjustments.id, item.id), eq(adjustments.state, 'applied')))
      if (!repo || !row?.before || !row.appliedAt) return
      const after = await sample(tx, repo.fullName, row.appliedAt, false)
      const result = compare(row.before, after)
      await tx
        .update(adjustments)
        .set({ ...result, after, decidedAt: result.state === 'applied' ? null : new Date() })
        .where(eq(adjustments.id, row.id))
    })
}
