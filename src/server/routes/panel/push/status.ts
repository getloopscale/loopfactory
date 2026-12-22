import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { isSubscribed } from '../../../push/store'

/**
 * Whether this browser is subscribed as the owner's device: a person who signed in on the same browser may hold its
 * subscription now (#1196).
 */
export const POST = route()
  .policy(ownerOnly)
  .body(z.object({ endpoint: PushEndpoint }))
  .handler(async ({ body }) => ({
    subscribed: await isSubscribed(getDb(), body.endpoint, null),
  }))
  .build()
