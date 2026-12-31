import { jsonObjects } from '../factory/review'

import { failed, labelOf, type Scorer, type ScorerLabel } from './scorers'

const REASON_MAX = 600
const CAUSE_MAX = 300

export type JudgeAnswer = { label: ScorerLabel; reason: string; cause: string | null }

/**
 * What a judge that answers with probabilities gave (`decisions.ts`): its verdict, undefined when the answer did not
 * read, the probability of the scorer's passing labels, and its own confidence; null where it gave none.
 */
export type DecidedAnswer = {
  answer: JudgeAnswer | undefined
  passProbability: number | null
  confidence: number | null
}

const text = (value: unknown, max: number) =>
  typeof value === 'string' ? value.trim().slice(0, max) : ''

/**
 * Reads the verdict a judge ended with: `{"label","reason","cause"}`, the label one of the scorer's own. The
 * last object that reads wins, as in a plan. Anything else is no answer, and the caller records an error: a
 * label outside the closed list is never rounded to the nearest one, and a failing label with no cause is no answer
 * either (#1946).
 */
export function parseVerdict(scorer: Scorer, answer: string): JudgeAnswer | undefined {
  for (const candidate of jsonObjects(answer).reverse()) {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    const label = typeof parsed.label === 'string' ? labelOf(scorer, parsed.label) : undefined
    const reason = text(parsed.reason, REASON_MAX)
    if (!label || reason === '') continue
    const cause = text(parsed.cause, CAUSE_MAX)
    // A failure that names no cause leads nowhere, so it is no answer (#1946).
    if (failed(label) && cause === '') continue
    return { label, reason, cause: cause || null }
  }
  return undefined
}
