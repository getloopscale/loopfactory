import { createHash } from 'node:crypto'

import { scorerInstructions } from '../agents/prompts/scorers'
import { oneShotAssistant, type AssistantSpec } from '../factory/assistant'

import type { DecidedAnswer } from './answer'
import { decisionsFingerprint, decisionsJudge, decisionsKey, isDecisionsModel } from './decisions'
import { scorerModel } from './judge-model'
import { SCORERS, scorerOf, type Scorer, type ScorerKey } from './scorers'

/**
 * What a judge answers about one finished pass, with what the answer cost: the text a model wrote, which
 * `parseVerdict` reads, or a verdict the Decisions API already decided (`decisions.ts`, #1706).
 */
export type JudgeReply =
  { response: string; cost: number } | { decided: DecidedAnswer; cost: number }

/** A model that reads one finished pass and answers one label. */
export type ScorerJudge = (message: string) => Promise<JudgeReply>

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
 * is stale, so a change of the prompt calls for the labelled set to be judged again. A text judge's is the hash of
 * its instructions, the same on every text model; a Decisions judge's covers its question and band too
 * (`decisionsFingerprint`), so it never shares a calibration or an evaluator with a text judge (#1706).
 */
export const instructionsFingerprint = (key: ScorerKey, model: string): string =>
  isDecisionsModel(model)
    ? decisionsFingerprint(scorerOf(key)!)
    : createHash('sha256').update(SCORER_SPECS[key].system).digest('hex').slice(0, 16)

/** The most one verdict may spend. */
const JUDGE_BUDGET_USD = 0.25

export { scorerModel }

/**
 * The judges, each on the model `modelOf` names for its scorer, built once per scorer and model. A scorer on
 * `DECISIONS_JUDGE_MODEL` is judged by the Decisions API with the key the environment holds; without one, building
 * its judge throws `MissingDecisionsKey`, which the pass logs as a judge that failed.
 */
export function modelScorerJudges(
  modelOf: (key: ScorerKey) => string = () => scorerModel(),
  env: NodeJS.ProcessEnv = process.env,
): (key: ScorerKey) => ScorerJudge {
  const built = new Map<string, ScorerJudge>()
  return (key) => {
    const model = modelOf(key)
    const id = `${key}\n${model}`
    let judge = built.get(id)
    if (!judge) {
      judge = isDecisionsModel(model)
        ? decisionsJudge(scorerOf(key)!, { apiKey: decisionsKey(env) })
        : oneShotAssistant(`scorer-${key}`, model, SCORER_SPECS[key], JUDGE_BUDGET_USD)
      built.set(id, judge)
    }
    return judge
  }
}
