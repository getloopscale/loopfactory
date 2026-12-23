import { route, type RouteSubject } from 'loopzero/server/define'

import { getDb } from '../../../db'
import { personOf } from '../../../panel/business-board'
import { roleOf, roles } from '../../../panel/policy'
import { subscriptionStatus } from '../../../push/store'
import { SubscribeBody } from '../../panel/push/subscribe'

/** POST keeps the subscription endpoint and keys out of URLs and access logs. */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(SubscribeBody)
  .handler(async ({ ctx, body }) => {
    const subject = (ctx as { subject?: RouteSubject }).subject
    if (!roleOf(subject)) return Response.json({ id: null }, { status: 403 })
    const status = await subscriptionStatus(getDb(), body, personOf(subject))
    return Response.json(status, { headers: { 'Cache-Control': 'no-store' } })
  })
  .build()
