import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'
import { businessDeps, workDeps, refusal } from '../../../../panel/deps'
import { roles } from '../../../../panel/policy'
import { actOnPlan, PlanStartForbidden } from '../../../../panel/request-plans'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .body(
    z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('confirm'),
        items: z
          .array(
            z.object({
              id: z.number().int().positive(),
              title: z.string().trim().min(1).max(200),
              body: z.string().trim().min(1).max(10000),
              selected: z.boolean(),
            }),
          )
          // An empty retry can only finish a plan with every selected issue recorded.
          .max(30),
      }),
      z.object({ kind: z.literal('start'), itemId: z.number().int().positive() }),
      z.object({ kind: z.literal('accept') }),
    ]),
  )
  .handler(async ({ ctx, body, params }) => {
    try {
      return await actOnPlan(
        workDeps(),
        businessDeps(),
        (ctx as { subject?: RouteSubject }).subject,
        params.id,
        body,
      )
    } catch (error) {
      if (error instanceof PlanStartForbidden)
        return Response.json({ error: 'forbidden', message: error.message }, { status: 403 })
      return refusal(error)
    }
  })
  .build()
