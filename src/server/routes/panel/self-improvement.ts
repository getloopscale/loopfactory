import { route } from 'loopzero/server/define'

import { getDb } from '../../db'
import { ownRepository } from '../../evals/cases'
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
      repository: ownRepository(),
      scores: loopTraceScoresReader(),
    })
  })
  .build()
