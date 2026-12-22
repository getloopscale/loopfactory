import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { removeOwnedSubscription } from '../../../push/store'
import { pushPerson } from '../push'

/**
 * Removes this browser's subscription, only when it is the signed-in person's own device, and says whether it did: a
 * browser whose subscription another sign-in holds keeps it.
 */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(z.object({ endpoint: PushEndpoint }))
  .handler(async ({ body, ctx }) => {
    try {
      const removed = await removeOwnedSubscription(
        getDb(),
        { endpoint: body.endpoint },
        pushPerson(ctx),
      )
      return { ok: true, removed }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
