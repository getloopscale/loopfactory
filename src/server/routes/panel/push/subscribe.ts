import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { refusal } from '../../../panel/deps'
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
 * person holds is refused, and the browser subscribes anew (#1196).
 */
export const POST = route()
  .policy(ownerOnly)
  .body(SubscribeBody)
  .handler(async ({ body, request }) => {
    if (!pushConfig()) return Response.json({ configured: false }, { status: 409 })
    const userAgent = request.headers.get('user-agent') ?? undefined
    try {
      const row = await subscribeDevice(getDb(), body, userAgent, null)
      return { configured: true, id: row.id }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
