import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { acceptRequest } from '../../../panel/business-board'
import { businessDeps, refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'

/** Accepts a live request (#1194); a requester only one they created. */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ task: z.coerce.number().int().positive() }))
  .handler(async ({ params, ctx }) => {
    try {
      const subject = (ctx as { subject?: RouteSubject }).subject
      return await acceptRequest(businessDeps(), subject, params.task)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
