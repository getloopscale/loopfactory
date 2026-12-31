import { route } from 'loopzero/server/define'

import { getDb } from '../../db'
import { ownerOnly } from '../../panel/policy'
import { dbTasksOf, trustBoard } from '../../panel/trust-board'

/** What the trust layer found in the factory's conversations (#1959). */
export const GET = route()
  .policy(ownerOnly)
  .handler(async () => trustBoard(dbTasksOf(getDb())))
  .build()
