import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { personOf } from '../../../panel/business-board'
import { roleOf, roles } from '../../../panel/policy'
import { registerDevice } from '../../../push/pass'
import { SubscribeBody } from '../../panel/push/subscribe'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(SubscribeBody.extend({ allRequests: z.boolean().default(false) }).strict())
  .handler(async ({ ctx, request, body }) => {
    const subject = (ctx as { subject?: RouteSubject }).subject
    const personId = personOf(subject)
    if (personId === null || (body.allRequests && roleOf(subject) !== 'pm'))
      return Response.json({ error: 'Invalid notification scope' }, { status: 403 })
    return registerDevice(getDb(), { endpoint: body.endpoint, keys: body.keys }, request, {
      personId,
      allRequests: body.allRequests,
    })
  })
  .build()
