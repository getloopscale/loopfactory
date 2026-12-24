import { requestPlan } from '../../../panel/request-plans'
import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { roles } from '../../../panel/policy'
import { refusal } from '../../../panel/deps'

export const GET = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .handler(async ({ ctx, params }) => {
    try {
      return await requestPlan(getDb(), (ctx as { subject?: RouteSubject }).subject, params.id)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
