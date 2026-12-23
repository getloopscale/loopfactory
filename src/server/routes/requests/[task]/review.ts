import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { REVIEW_NOTE_LIMIT } from '../../../../shared/business-board'
import { reviewLive } from '../../../panel/business-review'
import { businessDeps, refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ task: z.coerce.number().int().positive() }))
  .body(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('accept') }),
      z.object({
        kind: z.literal('changes'),
        note: z.string().trim().min(1).max(REVIEW_NOTE_LIMIT),
      }),
    ]),
  )
  .handler(async ({ params, body, ctx }) => {
    try {
      return await reviewLive(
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
