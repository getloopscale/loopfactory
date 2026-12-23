import { route } from 'loopzero/server/define'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { SubscribeBody } from '../../../push/subscription'
import { pushConfig } from '../../../push/config'
import { baselineSubscription } from '../../../push/pass'
import { saveSubscription } from '../../../push/store'

export { SubscribeBody }

/** Keeps this browser's subscription. Subscribing twice with one endpoint keeps one row. */
export const POST = route()
  .policy(ownerOnly)
  .body(SubscribeBody)
  .handler(async ({ body, request }) => {
    if (!pushConfig()) return Response.json({ configured: false }, { status: 409 })
    const db = getDb()
    const row = await saveSubscription(
      db,
      body,
      request.headers.get('user-agent') ?? undefined,
      null,
      false,
      baselineSubscription,
    )
    return { configured: true, id: row.id }
  })
  .build()
