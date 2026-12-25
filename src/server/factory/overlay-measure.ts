import { and, asc, desc, eq, gt, inArray, lte, sql } from 'drizzle-orm'
import type { Measures } from '../../shared/overlay'
import type { ColumnEvent } from '../../shared/business-board'
import type { Database } from '../db'
import {
  agentRun,
  decision,
  evidence,
  overlayAdjustment as adjustments,
  question,
  repository,
  stageEvent,
  task,
} from '../db/schema'
import { liveAt, personStepped, sentBack } from '../panel/business-metrics'
import { personDecisions } from '../metrics/history'

export const WINDOW = 10
export function verdict(before: Measures, after: Measures) {
  if (after.tasks.length < WINDOW) return
  // The baseline is frozen. Compare rates over whatever history existed at application.
  if (!before.tasks.length)
    return { state: 'kept' as const, reason: 'No prior tasks were available for comparison.' }
  const worse = [
    after.autonomous < before.autonomous && 'fewer releases without a person',
    after.sentBack > before.sentBack && 'more send-backs',
    after.red > before.red && 'more tasks with failed checks',
    before.costUsd !== null &&
      after.costUsd !== null &&
      after.costUsd > before.costUsd &&
      'higher cost per task',
  ].filter(Boolean)
  if (worse.length) return { state: 'undone' as const, reason: worse.join(', ') }
  return { state: 'kept' as const, reason: 'No comparable measure worsened.' }
}

// Freeze the baseline on application. Only tasks created after that instant can enter the follow-up.
export async function sample(
  db: Database,
  name: string,
  at: Date,
  after: boolean,
): Promise<Measures> {
  const order = after ? asc : desc
  const rows = await db
    .select({ id: task.id, createdAt: task.createdAt })
    .from(task)
    .where(
      and(
        sql`lower(${task.repository})=lower(${name})`,
        inArray(task.stage, ['released', 'failed', 'handoff']),
        after ? gt(task.createdAt, at) : lte(task.createdAt, at),
      ),
    )
    .orderBy(order(task.createdAt), order(task.id))
    .limit(WINDOW)
  const tasks = rows.map((row) => row.id)
  const result: Measures = { tasks, autonomous: 0, sentBack: 0, red: 0, costUsd: null }
  if (!tasks.length) return result
  const events = await db
    .select()
    .from(stageEvent)
    .where(inArray(stageEvent.taskId, tasks))
    .orderBy(stageEvent.id)
  const answers = await db
    .select({
      taskId: question.taskId,
      askedAt: question.askedAt,
      answeredAt: question.answeredAt,
      answeredBy: question.answeredBy,
    })
    .from(question)
    .where(inArray(question.taskId, tasks))
  const decisions = await db.select().from(decision).where(inArray(decision.taskId, tasks))
  const failures = await db
    .selectDistinct({ id: evidence.taskId })
    .from(evidence)
    .where(and(inArray(evidence.taskId, tasks), eq(evidence.passed, false)))
  const costs = await db
    .select({ id: agentRun.taskId, cost: agentRun.costUsd })
    .from(agentRun)
    .where(inArray(agentRun.taskId, tasks))
  result.red = failures.length / tasks.length
  if (tasks.every((id) => costs.some((c) => c.id === id)) && costs.every((c) => c.cost !== null))
    result.costUsd = costs.reduce((sum, c) => sum + (c.cost ?? 0), 0) / tasks.length
  for (const { id, createdAt } of rows) {
    const metric = {
      createdAt: createdAt.toISOString(),
      events: events
        .filter((e) => e.taskId === id)
        .map((e) => ({
          stage: e.stage,
          at: e.at.toISOString(),
          detail: e.detail as ColumnEvent['detail'],
        })),
      questions: answers
        .filter((q) => q.taskId === id)
        .map((q) => ({
          askedAt: q.askedAt.toISOString(),
          answeredAt: q.answeredAt?.toISOString() ?? null,
          answeredBy: q.answeredBy,
        })),
    }
    const human = personDecisions(
      decisions.filter((d) => d.taskId === id).map((d) => ({ ...d, repository: name })),
    )
    if (liveAt(metric) !== null && !personStepped(metric, Infinity) && !human.length)
      result.autonomous++
    if (sentBack(metric, Infinity)) result.sentBack++
  }
  result.autonomous /= tasks.length
  result.sentBack /= tasks.length
  return result
}

export async function measureOverlays(db: Database) {
  const pending = await db
    .select({ row: adjustments, name: repository.fullName })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(eq(adjustments.state, 'applied'))
  for (const { row, name } of pending) {
    if (!row.before || !row.appliedAt) continue
    const after = await sample(db, name, row.appliedAt, true)
    const decision = verdict(row.before, after)
    await db
      .update(adjustments)
      .set({ after, ...decision, decidedAt: decision ? new Date() : undefined })
      .where(and(eq(adjustments.id, row.id), eq(adjustments.state, 'applied')))
  }
}
