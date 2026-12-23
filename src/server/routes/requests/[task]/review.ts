import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { reviewRequest } from '../../../panel/business-review'
import { businessDeps, refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ task: z.coerce.number().int().positive() }))
  .body(
    z.discriminatedUnion('action', [
      z.object({ action: z.literal('accept') }),
      z.object({ action: z.literal('changes'), note: z.string().trim().min(1).max(2000) }),
    ]),
  )
  .handler(async ({ params, body, ctx }) => {
    try {
      return await reviewRequest(
        businessDeps(),
        (ctx as { subject?: RouteSubject }).subject,
        params.task,
        body,
      )
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
