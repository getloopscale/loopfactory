import { createHash } from 'node:crypto'

import { scorerInstructions } from '../agents/prompts/scorers'
import { oneShotAssistant, type AssistantSpec, type OneShot } from '../factory/assistant'

import { scorerModel } from './judge-model'
import { SCORERS, type Scorer, type ScorerKey } from './scorers'

/** A model that reads one finished pass and answers one label, with what the answer cost. */
export type ScorerJudge = OneShot

/**
 * Each scorer's judge as an assistant: no tools at all. It reads a transcript that holds text anybody may have
 * written and answers in one round, so it gets no knowledge tool either (#910).
 */
const spec = (scorer: Scorer): AssistantSpec => ({
  system: scorerInstructions(scorer),
  tools: {},
  asks: {},
  knowledge: false,
})

export const SCORER_SPECS: Record<ScorerKey, AssistantSpec> = Object.fromEntries(
  SCORERS.map((scorer) => [scorer.key, spec(scorer)]),
) as Record<ScorerKey, AssistantSpec>

/**
 * A hash of what a scorer's judge is told (#1235): a calibration run records it, and a run for other instructions
 * is stale, so a change of the prompt calls for the labelled set to be judged again.
 */
export const instructionsFingerprint = (key: ScorerKey): string =>
  createHash('sha256').update(SCORER_SPECS[key].system).digest('hex').slice(0, 16)

/** The most one verdict may spend. */
const JUDGE_BUDGET_USD = 0.25

export { scorerModel }

/** The judges, each on the model `modelOf` names for its scorer, built once per scorer and model. */
export function modelScorerJudges(
  modelOf: (key: ScorerKey) => string = () => scorerModel(),
): (key: ScorerKey) => ScorerJudge {
  const built = new Map<string, ScorerJudge>()
  return (key) => {
    const model = modelOf(key)
    const id = `${key}\n${model}`
    let judge = built.get(id)
    if (!judge) {
      judge = oneShotAssistant(`scorer-${key}`, model, SCORER_SPECS[key], JUDGE_BUDGET_USD)
      built.set(id, judge)
    }
    return judge
  }
}
