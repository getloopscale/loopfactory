import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import { businessColumn, shipmentOf } from '../../shared/business-board'
import type { Stage } from '../../shared/panel'
import type { Database } from '../db'
import { businessRequest, question, stageEvent, task } from '../db/schema'

import type { RequestItem } from './notify'

/** As on the board, only the newest question and the last release count. Include older Live
 * requests too, so crossing the board's display cutoff never resets a delivery. */
export async function requestItems(db: Database): Promise<RequestItem[]> {
  const rows = await db
    .select({
      requestId: businessRequest.id,
      taskId: task.id,
      title: task.issueTitle,
      stage: task.stage,
      personId: businessRequest.personId,
      at: stageEvent.at,
      detail: stageEvent.detail,
      questionId: question.id,
      answer: question.answer,
    })
    .from(task)
    .leftJoin(
      businessRequest,
      and(
        eq(task.issueNumber, businessRequest.issueNumber),
        sql`lower(${task.repository}) = lower(${businessRequest.repository})`,
      ),
    )
    .innerJoin(
      stageEvent,
      eq(
        stageEvent.id,
        db
          .select({ id: stageEvent.id })
          .from(stageEvent)
          .where(and(eq(stageEvent.taskId, task.id), eq(stageEvent.stage, task.stage)))
          .orderBy(desc(stageEvent.id))
          .limit(1),
      ),
    )
    .leftJoin(
      question,
      eq(
        question.id,
        db
          .select({ id: question.id })
          .from(question)
          .where(eq(question.taskId, task.id))
          .orderBy(desc(question.id))
          .limit(1),
      ),
    )
    .where(and(eq(task.source, 'github'), inArray(task.stage, ['waiting', 'released'])))
  return requestItemsOf(
    rows.map((row) => ({ ...row, detail: row.detail as Record<string, unknown> | null })),
  )
}

/** One task the push reads, with the request behind it when one was made on the board. */
export type RequestRow = {
  requestId: number | null
  taskId: number
  title: string
  stage: Stage
  personId: number | null
  at: Date
  detail: Record<string, unknown> | null
  questionId: number | null
  answer: string | null
}

/**
 * The items the push sends for the requests made on the board, with the board's own rule (`businessColumn`): a
 * question waiting for its answer, and a delivered request waiting for its requester. A task nobody requested is no
 * request: what it ships is accepted when it ships, so nobody is told to accept it (#1980).
 */
export function requestItemsOf(rows: readonly RequestRow[]): RequestItem[] {
  const items: RequestItem[] = []
  for (const row of rows) {
    const requested = row.requestId !== null
    const release = shipmentOf(row.stage === 'released' ? row.detail : null)
    const column = businessColumn(
      { stage: row.stage, column: row.stage === 'waiting' ? 'waiting' : 'released' },
      { shipped: release.shipped, answered: row.answer !== null, requested },
    )
    // A question of a task nobody requested reaches the owner through the inbox, not as a request.
    if ((column === 'needs_answer' && requested) || column === 'to_accept') {
      items.push({
        taskId: row.taskId,
        personId: row.personId,
        title: row.title,
        at: row.at.toISOString(),
        questionId: row.questionId,
        versions: release.versions,
      })
    }
  }
  return items
}
