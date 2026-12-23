import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'
import { getDb } from '../../../db'
import { personOf } from '../../../panel/business-board'
import { roles } from '../../../panel/policy'
import { removeSubscriptionById } from '../../../push/store'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(z.object({ id: z.number().int().positive() }))
  .handler(async ({ ctx, body }) => {
    const personId = personOf((ctx as { subject?: RouteSubject }).subject)
    if (personId === null) return { ok: false }
    return { ok: (await removeSubscriptionById(getDb(), body.id, personId)).length > 0 }
  })
  .build()
