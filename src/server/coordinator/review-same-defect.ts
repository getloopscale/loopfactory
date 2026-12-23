import { and, asc, eq, notLike } from 'drizzle-orm'
import { z } from 'zod'

import { SAME_DEFECT_INSTRUCTIONS } from '../agents/prompts/redesign'
import type { Database } from '../db'
import { review } from '../db/schema'
import { oneShotAssistant, type AssistantSpec } from '../factory/assistant'
import { coordinatorModel } from '../factory/models'
import { dataBlock } from '../factory/prompt-data'
import { blockingCount, OUTSIDE_THE_PLAN, renderFindings, type Finding } from '../factory/review'

import type { ScopeDrafter } from './draft'
import type { TaskException } from './exceptions'
import { FINDINGS_MAX, wholeAnswer } from './redesign'
import type { ReviewRound } from './scope'

/**
 * The step that tells a review that keeps finding one defect class from one that asks for different things (#1354).
 * A one-round judge reads only the blocking findings of the last three rounds and answers whether they are instances
 * of one defect, and which. A `review_plateau` it says yes to becomes a `review_same_defect`; no judge, a judge that
 * throws, an answer that does not parse or says no leave the plateau as it was, so it is scoped as before.
 */

/** The judge as an assistant: no tools and no knowledge, since it answers in one round (#910). */
export const SAME_DEFECT_SPEC: AssistantSpec = {
  system: SAME_DEFECT_INSTRUCTIONS,
  tools: {},
  asks: {},
  knowledge: false,
}

/** The most one judgement may spend. */
const JUDGE_BUDGET_USD = 0.5

export function modelSameDefectJudge(model: string = coordinatorModel()): ScopeDrafter {
  return oneShotAssistant('same-defect-judge', model, SAME_DEFECT_SPEC, JUDGE_BUDGET_USD)
}

/** How many rounds in a row must find the same defect. */
export const SAME_DEFECT_ROUNDS = 3

const blocking = (findings: Finding[]) =>
  findings.filter((f) => f.severity !== 'minor' && f.issue !== OUTSIDE_THE_PLAN)

/**
 * The last three rounds of the review, each with only its blocking findings, or nothing when any of them asked for no
 * change: a round that approved or gave no verdict breaks the run of the same defect.
 */
export function lastRounds(reviews: ReviewRound[]): ReviewRound[] | undefined {
  const last = reviews.slice(-SAME_DEFECT_ROUNDS)
  if (last.length < SAME_DEFECT_ROUNDS) return undefined
  if (last.some((r) => r.verdict !== 'changes' || blockingCount(r.findings) === 0)) return undefined
  return last.map((r) => ({ ...r, findings: blocking(r.findings) }))
}

/**
 * What the judge reads: the blocking findings of each round, whole, and nothing else, fenced as data. Findings too long
 * to give whole give nothing, and the plateau is not classified: a cut could hide a finding of another class.
 */
export function sameDefectMessage(rounds: ReviewRound[]): string | undefined {
  const findings = rounds.map((r) => renderFindings(r.findings))
  if (findings.join('\n\n').length > FINDINGS_MAX) return undefined
  return dataBlock('review-rounds', findings.map((f, i) => `Round ${i + 1}:\n${f}`).join('\n\n'))
}

/** The longest defect name kept: a longer one is not a name, and the answer is not read. */
const DEFECT_MAX = 300

const verdictSchema = z.object({ same: z.boolean(), defect: z.string() }).strict()

/**
 * The defect class the judge named, or nothing for any answer that is not, as a whole, exactly
 * `{"same":true,"defect":"..."}` with a name: an object nested in it or beside it never counts.
 */
export function parseSameDefect(answer: string): string | undefined {
  const whole = wholeAnswer(answer)
  if (!whole.ok) return undefined
  const parsed = verdictSchema.safeParse(whole.value)
  if (!parsed.success || !parsed.data.same) return undefined
  const defect = parsed.data.defect.trim().replace(/\s+/g, ' ')
  return defect === '' || defect.length > DEFECT_MAX ? undefined : defect
}

/** Every review of the task, oldest first, without a lens's rows. */
export async function reviewsOf(db: Database, taskId: number): Promise<ReviewRound[]> {
  const rows = await db
    .select({
      round: review.round,
      sha: review.sha,
      verdict: review.verdict,
      summary: review.summary,
      findings: review.findings,
    })
    .from(review)
    .where(and(eq(review.taskId, taskId), notLike(review.reviewer, 'lens:%')))
    .orderBy(asc(review.id))
  return rows.map((r) => ({ ...r, findings: r.findings as Finding[] }))
}

export type SameDefectDeps = {
  db: Database
  /** The judge; without one every plateau stays a plateau. */
  sameDefectJudge?: ScopeDrafter
}

/** The exception, made a `review_same_defect` when the judge names the one defect of the last three rounds. */
export async function judgeSameDefect(
  deps: SameDefectDeps,
  exception: TaskException,
): Promise<TaskException> {
  if (exception.kind !== 'review_plateau' || !deps.sameDefectJudge) return exception
  try {
    const rounds = lastRounds(await reviewsOf(deps.db, exception.taskId))
    if (!rounds) return exception
    const message = sameDefectMessage(rounds)
    if (message === undefined) return exception
    const answer = await deps.sameDefectJudge(message)
    const defect = parseSameDefect(answer.response)
    return defect === undefined ? exception : { ...exception, kind: 'review_same_defect', defect }
  } catch {
    return exception
  }
}
