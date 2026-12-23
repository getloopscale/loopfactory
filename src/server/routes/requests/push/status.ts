import { route, type RouteSubject } from 'loopzero/server/define'
import { getDb } from '../../../db'
import { personOf } from '../../../panel/business-board'
import { roles, roleOf } from '../../../panel/policy'
import { subscriptionStatus } from '../../../push/store'
import { SubscribeBody } from '../../panel/push/subscribe'

/** Check this browser's keys against the current session. Never reveal who else owns an endpoint. */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(SubscribeBody)
  .handler(async ({ ctx, body }) => {
    const subject = (ctx as { subject?: RouteSubject }).subject
    const personId = personOf(subject)
    if (personId === null && roleOf(subject) !== 'owner') return { subscribed: false }
    return subscriptionStatus(getDb(), body, personId)
  })
  .build()
