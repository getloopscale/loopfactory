import { and, asc, eq, notLike } from 'drizzle-orm'

import { SAME_DEFECT_INSTRUCTIONS } from '../agents/prompts/redesign'
import type { Database } from '../db'
import { review } from '../db/schema'
import { oneShotAssistant, type AssistantSpec } from '../factory/assistant'
import { coordinatorModel } from '../factory/models'
import { dataBlock } from '../factory/prompt-data'
import {
  blockingCount,
  jsonObjects,
  OUTSIDE_THE_PLAN,
  renderFindings,
  type Finding,
} from '../factory/review'

import type { ScopeDrafter } from './draft'
import type { TaskException } from './exceptions'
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

const ROUND_MAX = 2_500

/** What the judge reads: the blocking findings of each round, and nothing else, fenced as data. */
export function sameDefectMessage(rounds: ReviewRound[]): string {
  const text = rounds
    .map((r, i) => `Round ${i + 1}:\n${renderFindings(r.findings)}`.slice(0, ROUND_MAX))
    .join('\n\n')
  return dataBlock('review-rounds', text)
}

/** The defect class the judge named, or nothing for any answer that is not a plain yes with a name. */
export function parseSameDefect(answer: string): string | undefined {
  for (const candidate of jsonObjects(answer).reverse()) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch {
      continue
    }
    const v = value as { same?: unknown; defect?: unknown }
    if (typeof v?.same !== 'boolean') continue
    if (v.same !== true || typeof v.defect !== 'string') return undefined
    const defect = v.defect.trim().replace(/\s+/g, ' ')
    return defect === '' ? undefined : defect.slice(0, 300)
  }
  return undefined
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
    const answer = await deps.sameDefectJudge(sameDefectMessage(rounds))
    const defect = parseSameDefect(answer.response)
    return defect === undefined ? exception : { ...exception, kind: 'review_same_defect', defect }
  } catch {
    return exception
  }
}
