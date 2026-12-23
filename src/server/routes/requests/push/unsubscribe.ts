import { route, type RouteSubject } from 'loopzero/server/define'
import { getDb } from '../../../db'
import { personOf } from '../../../panel/business-board'
import { roles } from '../../../panel/policy'
import { removeSubscription } from '../../../push/store'
import { SubscribeBody } from '../../panel/push/subscribe'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(SubscribeBody.pick({ endpoint: true }))
  .handler(async ({ ctx, body }) => {
    const personId = personOf((ctx as { subject?: RouteSubject }).subject)
    if (personId === null) return { ok: false }
    return { ok: (await removeSubscription(getDb(), body.endpoint, personId)).length > 0 }
  })
  .build()
