import { and, asc, count, countDistinct, desc, eq, gt, inArray, lte, sql } from 'drizzle-orm'
import type { Measures } from '../../shared/overlay'
import type { ColumnEvent } from '../../shared/business-board'
import type { Database } from '../db'
import { agentRun, decision, evidence, question, stageEvent, task } from '../db/schema'
import { liveAt, personStepped, sentBack } from '../panel/business-metrics'
import { recordedCost } from './overlay'
import { personDecisions } from '../metrics/history'

export const WINDOW = 10
export function verdict(before: Measures, after: Measures) {
  if (before.tasks.length < WINDOW || after.tasks.length < WINDOW) return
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
  const [costs] = await db
    .select({
      tasks: countDistinct(agentRun.taskId),
      passes: count(),
      priced: count(agentRun.costUsd),
      total: recordedCost(),
    })
    .from(agentRun)
    .where(inArray(agentRun.taskId, tasks))
  result.red = failures.length / tasks.length
  if (costs.tasks === tasks.length && costs.passes === costs.priced)
    result.costUsd = Number(costs.total) / tasks.length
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
