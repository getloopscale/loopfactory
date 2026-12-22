import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { askForChanges } from '../../../panel/business-board'
import { businessDeps, refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'

/** Asks for changes to a live request in a follow-up request (#1194); a requester only on one they created. */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ task: z.coerce.number().int().positive() }))
  .body(z.object({ note: z.string().max(4_000) }))
  .handler(async ({ params, body, ctx }) => {
    try {
      const subject = (ctx as { subject?: RouteSubject }).subject
      return await askForChanges(businessDeps(), subject, params.task, body.note)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
