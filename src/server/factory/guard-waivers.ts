import type { AnswerReply } from '../db/schema'

/**
 * A deleted test file the owner said is wanted (#1642): the guard then keeps its finding as a minor note for that
 * path, on that task, citing the question the owner answered.
 */
export type GuardWaiver = { path: string; questionId: number }

/**
 * The waivers of a task's answered questions. Only a reply typed on the board by the verified owner counts, and only
 * its structured `waives` field: no answer text, comment, automated reply or issue text grants one.
 */
export function guardWaivers(
  questions: { questionId?: number; replies?: AnswerReply[] | null }[] | undefined,
): GuardWaiver[] {
  const waivers: GuardWaiver[] = []
  for (const q of questions ?? []) {
    if (q.questionId === undefined) continue
    for (const reply of q.replies ?? []) {
      if (reply.source !== 'board' || reply.verifiedOwner !== true) continue
      for (const path of reply.waives ?? []) {
        if (typeof path === 'string') waivers.push({ path, questionId: q.questionId })
      }
    }
  }
  return waivers
}
