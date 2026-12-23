import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'
import { getDb } from '../../../db'
import { personOf } from '../../../panel/business-board'
import { roles, roleOf } from '../../../panel/policy'
import { pushConfig } from '../../../push/config'
import { baselineDevice } from '../../../push/pass'
import { saveSubscription } from '../../../push/store'
import { SubscribeBody } from '../../panel/push/subscribe'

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
    if (!pushConfig()) return Response.json({ configured: false }, { status: 409 })
    const row = await saveSubscription(
      getDb(),
      body,
      request.headers.get('user-agent') ?? undefined,
      personId,
      body.allRequests,
      baselineDevice,
    )
    return { configured: true, id: row.id }
  })
  .build()
