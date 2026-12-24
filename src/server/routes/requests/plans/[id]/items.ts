import { requestPlan } from '../../../../panel/request-plans'
import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../../db'
import { refusal } from '../../../../panel/deps'
import { roles } from '../../../../panel/policy'
import { savePlanItems } from '../../../../panel/work'

export const PUT = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .body(
    z.object({
      items: z
        .array(
          z.object({
            id: z.number().int().positive(),
            title: z.string().max(300),
            body: z.string().max(12_000),
            selected: z.boolean(),
          }),
        )
        .min(1)
        .max(30)
        .refine((items) => items.some((i) => i.selected)),
    }),
  )
  .handler(async ({ ctx, params, body }) => {
    try {
      await requestPlan(getDb(), (ctx as { subject?: RouteSubject }).subject, params.id)
      await savePlanItems(getDb(), params.id, body.items)
      return { ok: true }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
