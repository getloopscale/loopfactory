import { route } from 'loopzero/server/define'

import { getDb } from '../../db'
import { FACTORY_REPOSITORY } from '../../evals/cases'
import { ownerOnly } from '../../panel/policy'
import { loopTraceScoresReader, selfImprovementBoard } from '../../panel/self-improvement-board'
import { scorerModel } from '../../scoring/judge-model'
import { readSettings } from '../../scoring/settings-store'

export const GET = route()
  .policy(ownerOnly)
  .handler(async () => {
    const db = getDb()
    return selfImprovementBoard(db, {
      settings: await readSettings(db),
      defaultModel: scorerModel(),
      repository: FACTORY_REPOSITORY,
      scores: loopTraceScoresReader(),
    })
  })
  .build()
