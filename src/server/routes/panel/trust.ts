import { route } from 'loopzero/server/define'

import { getDb } from '../../db'
import { trustView } from '../../panel/trust-board'
import { ownerOnly } from '../../panel/policy'
import { tasksOfConversations } from '../../trust/conversations'

/** What the trust layer found in the factory's conversations (#1959). Reads only. */
export const GET = route()
  .policy(ownerOnly)
  .handler(() => trustView((ids) => tasksOfConversations(getDb(), ids)))
  .build()
