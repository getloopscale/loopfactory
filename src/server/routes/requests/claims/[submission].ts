import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { settleRequest } from '../../../panel/business-board'
import { FOLLOW_UP_SUBMISSION } from '../../../../shared/business-board'
import { businessDeps, refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'

/**
 * Checks again a request whose issue is not known (GitHub's answer was lost): its creator learns whether the App
 * opened it, or, once no call can still open it, that it is to be created again.
 */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ submission: z.string().uuid().or(z.string().regex(FOLLOW_UP_SUBMISSION)) }))
  .handler(async ({ params, ctx }) => {
    try {
      const subject = (ctx as { subject?: RouteSubject }).subject
      return await settleRequest(businessDeps(), subject, params.submission)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
