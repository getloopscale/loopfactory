import { and, asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm'
import { retryableFailure } from '../../shared/panel'
import { retryAt } from '../factory/auto-retry'
import { automaticRunsSincePerson } from '../panel/queries'
import type { Database } from '../db'
import {
  decision,
  overlayAdjustment as adjustments,
  repository,
  task,
  taskOverlay,
} from '../db/schema'
import { answeredByPerson } from '../panel/business-metrics'
import { byPerson } from '../metrics/history'
import { compare, summarize, WINDOW } from './measure'

// A failed task is settled only once the same retry policy used by the board has no next run.
function pendingRetry(row: {
  failure: { detail: Record<string, unknown> | null; at: string } | null
  automatic: number
}) {
  return (
    !!row.failure &&
    retryAt({
      retryable: retryableFailure(row.failure.detail),
      failedAt: new Date(row.failure.at),
      automaticRetries: Number(row.automatic),
    }) !== null
  )
}

/** Skip unsettled failures before filling either ten-task window. */
export async function sample(db: Database, name: string, ids: number[], before: boolean) {
  // A task can wait in the queue across application. Partition and order by
  // actual overlay reads, skipping mixed tasks and work without a recorded read.
  const batch = (seen: number[]) =>
    db
      .select({
        id: task.id,
        stage: task.stage,
        failure: sql<{
          detail: Record<string, unknown> | null
          at: string
        } | null>`case when "task".stage='failed' then
        (select json_build_object('detail',detail,'at',at) from stage_event where task_id="task".id and stage='failed' order by id desc limit 1) end`,
        automatic: sql<number>`case when "task".stage='failed' then
        (select ${automaticRunsSincePerson()} from stage_event where task_id="task".id) else 0 end`,
        sentBack: sql<boolean>`exists(select 1 from stage_event e where e.task_id="task"."id" and e.stage='intake' and e.detail->>'decision'='request_changes' and e.detail->>'withdrawn' is distinct from 'true')`,
        red: sql<boolean>`exists(select 1 from evidence e where e.task_id="task"."id" and not e.passed)`,
        answers: sql<
          string | null
        >`(select string_agg(q.answered_by,',') from question q where q.task_id="task"."id" and q.answered_at is not null)`,
        handoff: sql<boolean>`exists(select 1 from stage_event e where e.task_id="task"."id" and e.stage='handoff')`,
        shipped: sql<boolean>`exists(select 1 from delivery d where d.task_id="task"."id" and d.kind='release' and d.actor<>'human')`,
        cost: sql<
          number | null
        >`(select case when count(*)=count(cost_usd) then sum(cost_usd::text::numeric)::float8 end from agent_run where task_id="task"."id" and not conversation)`,
      })
      .from(task)
      .innerJoin(taskOverlay, eq(taskOverlay.taskId, task.id))
      .where(
        and(
          sql`lower(${task.repository})=lower(${name})`,
          inArray(task.stage, ['released', 'failed', 'handoff']),
          // A release claims the stage before merging. A publication may also
          // be waiting there, even briefly after shipment has started.
          sql`(${task.stage} <> 'released' or (
            not exists (select 1 from publication p where p.task_id=${task.id} and p.status='waiting')
            and (exists (select 1 from delivery d where d.task_id=${task.id} and d.kind='release')
              or exists (select 1 from publication p where p.task_id=${task.id} and p.status='failed'))
          ))`,
          notInArray(task.id, seen),
          eq(taskOverlay.adjustmentIds, ids),
        ),
      )
      .orderBy(...[taskOverlay.firstRead, task.id].map((col) => (before ? desc(col) : asc(col))))
      .limit(WINDOW)
  const rows: Awaited<ReturnType<typeof batch>> = []
  const seen: number[] = []
  while (rows.length < WINDOW) {
    const remaining = WINDOW - rows.length
    const page = await batch(seen)
    rows.push(...page.filter((row) => !pendingRetry(row)).slice(0, remaining))
    if (page.length < WINDOW) break
    seen.push(...page.map((row) => row.id))
  }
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
      // Refresh settled tasks, but never substitute a different configuration
      // when the owner undoes a prior adjustment during this window.
      const { adjustmentIds } = row.before
      const before = {
        ...(await sample(tx, repo.fullName, adjustmentIds, true)),
        adjustmentIds,
      }
      const after = await sample(tx, repo.fullName, [...adjustmentIds, row.id], false)
      const result = compare(before, after)
      await tx
        .update(adjustments)
        .set({
          ...result,
          before,
          after,
          decidedAt: result.state === 'applied' ? null : new Date(),
        })
        .where(eq(adjustments.id, row.id))
    })
}
