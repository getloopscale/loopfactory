import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { pushConfig } from '../../../push/config'
import { baselineDevice } from '../../../push/pass'
import { saveSubscription, SubscriptionConflict } from '../../../push/store'

export const SubscribeBody = z.object({
  endpoint: PushEndpoint,
  keys: z.object({ p256dh: z.string().min(1).max(512), auth: z.string().min(1).max(512) }),
})

export async function subscribeDevice(
  body: z.infer<typeof SubscribeBody>,
  userAgent: string | null,
  personId: number | null,
  allRequests: boolean,
) {
  if (!pushConfig()) return Response.json({ configured: false }, { status: 409 })
  try {
    const row = await saveSubscription(
      getDb(),
      body,
      userAgent ?? undefined,
      personId,
      allRequests,
      baselineDevice,
    )
    return { configured: true, id: row.id }
  } catch (error) {
    if (!(error instanceof SubscriptionConflict)) throw error
    return Response.json({ error: 'Subscription could not be verified' }, { status: 409 })
  }
}

/** Keeps this browser's subscription. Subscribing twice with one endpoint keeps one row. */
export const POST = route()
  .policy(ownerOnly)
  .body(SubscribeBody)
  .handler(({ body, request }) =>
    subscribeDevice(body, request.headers.get('user-agent'), null, false),
  )
  .build()
