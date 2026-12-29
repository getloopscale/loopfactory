import { coordinatorModel } from '../factory/models'

import { ABSTENTION_BANDS, DECISIONS_JUDGE_MODEL } from './decisions'
import type { ScorerKey } from './scorers'

/**
 * The model the text judges run on by default: `FACTORY_SCORER_MODEL`, or the coordinator's. It is a setting of its
 * own so the judge is not the model whose work it judges.
 */
export const scorerModel = (env: NodeJS.ProcessEnv = process.env) =>
  env.FACTORY_SCORER_MODEL || coordinatorModel(env)

/**
 * The model a scorer's judge runs on when the owner chose none: the Decisions API for a scorer it was measured on
 * (an abstention band in `ABSTENTION_BANDS`, #1706), over `FACTORY_SCORER_MODEL`, and `scorerModel` for the others.
 */
export const defaultJudgeModel = (scorer: ScorerKey, env: NodeJS.ProcessEnv = process.env) =>
  ABSTENTION_BANDS[scorer] ? DECISIONS_JUDGE_MODEL : scorerModel(env)
