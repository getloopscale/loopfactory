import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { registerDevice } from '../../../push/pass'

export const SubscribeBody = z.object({
  endpoint: PushEndpoint,
  keys: z.object({ p256dh: z.string().min(1).max(512), auth: z.string().min(1).max(512) }),
})

/** Keeps this browser's subscription. Subscribing twice with one endpoint keeps one row. */
export const POST = route()
  .policy(ownerOnly)
  .body(SubscribeBody)
  .handler(({ body, request }) => registerDevice(getDb(), body, request))
  .build()
