import { getDb } from '../../../../../../db'
import { requestPlan } from '../../../../../../panel/request-plans'
import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { refusal, workDeps } from '../../../../../../panel/deps'
import { roles } from '../../../../../../panel/policy'
import { startPlanItem } from '../../../../../../panel/work'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(
    z.object({
      id: z.coerce.number().int().positive(),
      itemId: z.coerce.number().int().positive(),
    }),
  )
  .handler(async ({ ctx, params }) => {
    try {
      await requestPlan(getDb(), (ctx as { subject?: RouteSubject }).subject, params.id)
      await startPlanItem(workDeps(), params.id, params.itemId)
      return { ok: true }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
