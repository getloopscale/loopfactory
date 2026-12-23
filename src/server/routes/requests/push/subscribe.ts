import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'
import { personOf } from '../../../panel/business-board'
import { roles, roleOf } from '../../../panel/policy'
import { SubscribeBody, subscribeDevice } from '../../panel/push/subscribe'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(
    SubscribeBody.extend({
      expirationTime: z.number().nullable().optional(),
      allRequests: z.boolean().default(false),
    }).strict(),
  )
  .handler(async ({ ctx, body, request }) => {
    const subject = (ctx as { subject?: RouteSubject }).subject
    const personId = personOf(subject)
    if (personId === null || (body.allRequests && roleOf(subject) !== 'pm'))
      return Response.json({ ok: false }, { status: 403 })
    return subscribeDevice(body, request.headers.get('user-agent'), personId, body.allRequests)
  })
  .build()
