import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { pushConfig } from '../../../push/config'
import { subscribeDevice } from '../../../push/pass'

export const SubscribeBody = z.object({
  endpoint: PushEndpoint,
  keys: z.object({ p256dh: z.string().min(1).max(512), auth: z.string().min(1).max(512) }),
})

/**
 * Keeps this browser's subscription as the owner's device. Subscribing twice with one endpoint keeps one row; one a
 * person subscribed on this browser becomes the owner's again.
 */
export const POST = route()
  .policy(ownerOnly)
  .body(SubscribeBody)
  .handler(async ({ body, request }) => {
    if (!pushConfig()) return Response.json({ configured: false }, { status: 409 })
    const userAgent = request.headers.get('user-agent') ?? undefined
    const row = await subscribeDevice(getDb(), body, userAgent, null)
    return { configured: true, id: row.id }
  })
  .build()
