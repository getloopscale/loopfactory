import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { businessRequest, question, stageEvent, task } from '../db/schema'
import { requestMessage } from './notify'

/** Only linked board requests can notify, even for a PM. As on the board, the latest question and release win. */
export async function requestMessages(db: Database, origin: string) {
  const latestQuestion = db
    .select({ id: question.id, answer: question.answer, at: question.askedAt })
    .from(question)
    .where(eq(question.taskId, task.id))
    .orderBy(desc(question.id))
    .limit(1)
    .as('asked')
  const latestRelease = db
    .select({ detail: stageEvent.detail, at: stageEvent.at })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, task.id), eq(stageEvent.stage, 'released')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
    .as('release')
  const rows = await db
    .select({
      id: businessRequest.id,
      personId: businessRequest.personId,
      title: businessRequest.title,
      stage: task.stage,
      created: businessRequest.createdAt,
      asked: { id: latestQuestion.id, answer: latestQuestion.answer, at: latestQuestion.at },
      release: { at: latestRelease.at, detail: latestRelease.detail },
    })
    .from(businessRequest)
    .innerJoin(
      task,
      and(
        eq(task.issueNumber, businessRequest.issueNumber),
        sql`lower(${task.repository}) = lower(${businessRequest.repository})`,
      ),
    )
    .leftJoinLateral(latestQuestion, sql`true`)
    .leftJoinLateral(latestRelease, sql`true`)
    .where(inArray(task.stage, ['waiting', 'released']))
  return rows.flatMap((row) => {
    const message = requestMessage(row, origin)
    return message ? [{ personId: row.personId, message }] : []
  })
}
