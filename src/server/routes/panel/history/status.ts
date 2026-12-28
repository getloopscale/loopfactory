import { route } from 'loopzero/server/define'

import { ownerOnly } from '../../../panel/policy'
import { BASE_VARIABLE, traceBase } from '../../../trace/contract'

/** Whether history search is on, so the page can say it is off before anything is searched. */
export const GET = route()
  .policy(ownerOnly)
  .handler(async () => ({
    enabled: traceBase() !== undefined,
    variable: BASE_VARIABLE,
  }))
  .build()
