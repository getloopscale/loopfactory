import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { businessRequest, question, stageEvent, task } from '../db/schema'
import { boardMessage } from './notify'

/** Only the two relevant stages, with the newest question and release as on the board. */
export async function boardMessages(db: Database, origin: string) {
  const latestQuestion = db
    .select({ id: question.id, answer: question.answer, at: question.askedAt })
    .from(question)
    .where(eq(question.taskId, task.id))
    .orderBy(desc(question.id))
    .limit(1)
    .as('q')
  const latestRelease = db
    .select({ detail: stageEvent.detail, at: stageEvent.at })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, task.id), eq(stageEvent.stage, 'released')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
    .as('r')
  const rows = await db
    .select({
      id: task.id,
      title: task.issueTitle,
      stage: task.stage,
      createdAt: task.createdAt,
      personId: businessRequest.personId,
      question: { id: latestQuestion.id, answer: latestQuestion.answer, at: latestQuestion.at },
      release: { at: latestRelease.at, detail: latestRelease.detail },
    })
    .from(task)
    .leftJoin(
      businessRequest,
      and(
        eq(task.issueNumber, businessRequest.issueNumber),
        sql`lower(${task.repository}) = lower(${businessRequest.repository})`,
      ),
    )
    .leftJoinLateral(latestQuestion, eq(task.stage, 'waiting'))
    .leftJoinLateral(latestRelease, eq(task.stage, 'released'))
    .where(inArray(task.stage, ['waiting', 'released']))
  return rows.flatMap((row) => {
    const message = boardMessage(row, origin)
    return message ? [message] : []
  })
}
