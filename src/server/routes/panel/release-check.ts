import { route } from 'loopzero/server/define'

import { modeFromEnv } from '../../coordinator/mode'
import { getDb } from '../../db'
import { stagingFromEnv } from '../../release-check/deps'
import { ownRepository } from '../../evals/cases'
import { releaseCheckBoard } from '../../panel/release-check-board'
import { ownerOnly } from '../../panel/policy'

export const GET = route()
  .policy(ownerOnly)
  .handler(async () =>
    releaseCheckBoard(getDb(), ownRepository(), {
      mode: modeFromEnv(process.env, 'FACTORY_RELEASE_CHECK_MODE'),
      staging: stagingFromEnv(process.env) !== undefined,
    }),
  )
  .build()
