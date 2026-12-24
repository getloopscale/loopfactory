import { getDb } from '../../../../db'
import { requestPlan } from '../../../../panel/request-plans'
import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { refusal, workDeps } from '../../../../panel/deps'
import { roles } from '../../../../panel/policy'
import { createPlanIssues } from '../../../../panel/work'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .body(
    z.object({
      start: z.literal(true),
      approved: z
        .array(
          z.object({
            id: z.number().int().positive(),
            title: z.string().max(200),
            body: z.string().max(10000),
          }),
        )
        .min(1)
        .max(30),
    }),
  )
  .handler(async ({ ctx, params, body }) => {
    try {
      await requestPlan(getDb(), (ctx as { subject?: RouteSubject }).subject, params.id)
      return await createPlanIssues(workDeps(), params.id, body)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
