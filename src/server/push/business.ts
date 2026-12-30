import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import { businessColumn, shipmentOf } from '../../shared/business-board'
import type { Database } from '../db'
import { businessRequest, question, stageEvent, task } from '../db/schema'

import type { RequestItem } from './notify'

/** As on the board, only the newest question and the last release count. Include older Live
 * requests too, so crossing the board's display cutoff never resets a delivery. */
export async function requestItems(db: Database): Promise<RequestItem[]> {
  const rows = await db
    .select({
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
    .innerJoin(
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
  const items: RequestItem[] = []
  for (const row of rows) {
    const release = shipmentOf(
      row.stage === 'released' ? (row.detail as Record<string, unknown>) : null,
    )
    const column = businessColumn(
      { stage: row.stage, column: row.stage === 'waiting' ? 'waiting' : 'released' },
      { shipped: release.shipped, answered: row.answer !== null },
    )
    if (column === 'needs_answer' || column === 'to_accept') {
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
