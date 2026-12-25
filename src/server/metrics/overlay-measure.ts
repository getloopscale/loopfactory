import { retryableFailure } from '../../shared/panel'
import { comparableUsd, totalCost } from '../factory/overlay'
import { retryAt } from '../factory/auto-retry'
import { automaticRunsSincePerson } from '../panel/queries'
import { and, asc, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import type { Measures } from '../../shared/repository-overlay'
import type { ColumnEvent } from '../../shared/business-board'
import type { Database } from '../db'
import {
  publication,
  repository,
  task,
  stageEvent,
  agentRun,
  question,
  evidence,
  overlayAdjustment as adjustments,
} from '../db/schema'
import { liveAt, personStepped, sentBack } from '../panel/business-metrics'

export const MIN_BASELINE = 5
const WINDOW = 10
type Outcome = {
  id: number
  released: boolean
  sentBack: boolean
  red: boolean
  cost: number | null
}
export function summarize(rows: Outcome[]): Measures {
  const n = rows.length || 1
  return {
    tasks: rows.map((r) => r.id),
    released: rows.filter((r) => r.released).length / n,
    sentBack: rows.filter((r) => r.sentBack).length / n,
    red: rows.filter((r) => r.red).length / n,
    cost: rows.length && rows.every((r) => r.cost !== null) ? totalCost(rows, n) : null,
  }
}

export function comparison(before: Measures, after: Measures) {
  if (before.tasks.length < MIN_BASELINE || after.tasks.length < WINDOW) return undefined
  const worse = []
  if (after.released < before.released) worse.push('fewer_releases')
  if (after.sentBack > before.sentBack) worse.push('more_returns')
  if (after.red > before.red) worse.push('more_red')
  if (
    after.cost !== null &&
    before.cost !== null &&
    comparableUsd(after.cost) > comparableUsd(before.cost)
  )
    worse.push('higher_cost')
  return worse.length
    ? { state: 'undone' as const, decision: worse.join(',') }
    : { state: 'kept' as const, decision: 'stable' }
}

/** Freeze the baseline at application. Never count work already underway as exposed to the change. */
export async function sample(
  db: Database,
  name: string,
  adjustmentId: number,
  side: 'before' | 'after',
) {
  // Keep both sides on the same Postgres clock and preserve sub-millisecond task timestamps.
  const at = sql`(select applied_at from overlay_adjustment where id=${adjustmentId})`
  const prior = side === 'before'
  const order = prior ? desc : asc
  // Page past retries until the window contains ten settled tasks. A release can be
  // recorded before the workflow publishes and a failure can still be due another run.
  const rows: { id: number; createdAt: Date }[] = []
  for (let offset = 0; rows.length < WINDOW; offset += WINDOW) {
    const batch = await db
      .select({
        id: task.id,
        createdAt: task.createdAt,
        stage: task.stage,
        detail: sql<Record<
          string,
          unknown
        > | null>`(select detail from stage_event where task_id=task.id and stage=task.stage order by id desc limit 1)`,
        retries: sql<number>`case when ${task.stage}='failed' then (select ${automaticRunsSincePerson()} from stage_event where task_id=task.id) else 0 end`,
      })
      .from(task)
      .where(
        and(
          sql`lower(${task.repository}) = lower(${name})`,
          inArray(task.stage, ['released', 'failed', 'handoff']),
          prior ? lt(task.createdAt, at) : gte(task.createdAt, at),
          sql`not exists (select 1 from ${publication} where ${publication.taskId}=${task.id} and ${publication.status}='waiting')`,
        ),
      )
      .orderBy(order(task.createdAt), order(task.id))
      .limit(WINDOW)
      .offset(offset)
    for (const item of batch) {
      // The release claim sets the stage before GitHub merges. Only a recorded outcome settles it.
      if (item.stage === 'released' && (!item.detail || item.detail.publishing)) continue
      // Reset times affect when a retry is due, never whether it is scheduled.
      if (
        item.stage === 'failed' &&
        retryAt({
          retryable: retryableFailure(item.detail),
          failedAt: item.createdAt,
          automaticRetries: Number(item.retries),
        })
      )
        continue
      rows.push(item)
      if (rows.length === WINDOW) break
    }
    if (batch.length < WINDOW) break
  }
  const ids = rows.map((t) => t.id)
  if (!ids.length) return summarize([])
  const events = await db
    .select()
    .from(stageEvent)
    .where(inArray(stageEvent.taskId, ids))
    .orderBy(stageEvent.id)
  const questions = await db
    .select({
      taskId: question.taskId,
      askedAt: question.askedAt,
      answeredAt: question.answeredAt,
      answeredBy: question.answeredBy,
    })
    .from(question)
    .where(inArray(question.taskId, ids))
  // The gate reads the last retry for each check on each commit.
  const checks = await db
    .selectDistinctOn([evidence.taskId, evidence.sha, evidence.name], {
      taskId: evidence.taskId,
      passed: evidence.passed,
    })
    .from(evidence)
    .where(inArray(evidence.taskId, ids))
    .orderBy(evidence.taskId, evidence.sha, evidence.name, desc(evidence.id))
  const red = new Set(checks.filter((check) => !check.passed).map((check) => check.taskId))
  const costs = await db
    .select({ taskId: agentRun.taskId, cost: agentRun.costUsd })
    .from(agentRun)
    .where(inArray(agentRun.taskId, ids))
  return summarize(
    rows.map(({ id, createdAt }) => {
      const history = {
        createdAt: createdAt.toISOString(),
        events: events
          .filter((e) => e.taskId === id)
          .map((e) => ({
            stage: e.stage,
            at: e.at.toISOString(),
            detail: e.detail as ColumnEvent['detail'],
          })),
        questions: questions
          .filter((q) => q.taskId === id)
          .map((q) => ({
            ...q,
            askedAt: q.askedAt.toISOString(),
            answeredAt: q.answeredAt?.toISOString() ?? null,
          })),
      }
      const live = liveAt(history)
      const passes = costs.filter((c) => c.taskId === id)
      return {
        id,
        released:
          live !== null &&
          !personStepped(history, live) &&
          !sentBack(history, live) &&
          !history.events.some(
            (e) =>
              Date.parse(e.at) <= live &&
              ((e.stage === 'released' && e.detail?.actor === 'human') ||
                (e.stage === 'intake' &&
                  e.detail?.decision === 'retry' &&
                  e.detail.automatic !== true) ||
                (e.stage === 'done' && e.detail?.decision === 'resolve')),
          ),
        sentBack: history.events.some(
          (e) =>
            e.stage === 'intake' && e.detail?.decision === 'request_changes' && !e.detail.withdrawn,
        ),
        red: red.has(id),
        cost: passes.length && passes.every((p) => p.cost !== null) ? totalCost(passes) : null,
      }
    }),
  )
}

export async function measureOverlays(db: Database) {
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
      const [row] = await tx.select().from(adjustments).where(eq(adjustments.id, item.id))
      if (!repo || row?.state !== 'applied' || !row.appliedAt || !row.before) return
      const after = await sample(tx, repo.fullName, row.id, 'after')
      // A frozen baseline cannot grow. End an inconclusive trial at the same deadline
      // so a new project can measure its next adjustment against this window.
      const result =
        comparison(row.before, after) ??
        (after.tasks.length === WINDOW
          ? { state: 'undone' as const, decision: 'insufficient_baseline' }
          : undefined)
      await tx
        .update(adjustments)
        .set({ after, ...result, decidedAt: result ? new Date() : null })
        .where(eq(adjustments.id, row.id))
    })
}
