import { route } from 'loopzero/server/define'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { traceDestination } from '../../../trace/contract'
import { ResendBody, dbResendStore, resendTrace } from '../../../trace/resend'

/**
 * Queues again the passes of a period of at most `CANDIDATE_DAYS`, then their outcomes, verdicts and truth labels,
 * to the LoopTrace the factory sends to now (#1748). Answers how many of each it queued; what the destination
 * already got is never queued twice.
 */
export const POST = route()
  .policy(ownerOnly)
  .body(ResendBody)
  .handler(async ({ body }) => {
    const destination = traceDestination(process.env)
    if (!destination) {
      return Response.json(
        { error: 'tracing_off', message: 'FACTORY_TRACE_BASE_URL is not set' },
        { status: 409 },
      )
    }
    return resendTrace(dbResendStore(getDb()), destination, body)
  })
  .build()
