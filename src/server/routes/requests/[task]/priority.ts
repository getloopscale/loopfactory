import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { setPriority } from '../../../panel/business-board'
import { businessDeps, refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'

/** Gives a request another `priority:N` label. Only a PM (and the owner). */
export const POST = route()
  .policy(roles('pm'))
  .params(z.object({ task: z.coerce.number().int().positive() }))
  .body(z.object({ priority: z.number().int() }))
  .handler(async ({ params, body, ctx }) => {
    try {
      const subject = (ctx as { subject?: RouteSubject }).subject
      return await setPriority(businessDeps(), subject, params.task, body.priority)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
