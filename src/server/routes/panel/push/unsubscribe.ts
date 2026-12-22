import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { removeOwnedSubscription } from '../../../push/store'

/** Removes a device by its endpoint (this browser) or its id (another one, from the list). */
export const POST = route()
  .policy(ownerOnly)
  .body(z.union([z.object({ endpoint: PushEndpoint }), z.object({ id: z.number().int() })]))
  .handler(async ({ body }) => {
    // Only the owner's devices: a person's device on the list is theirs to remove.
    return { ok: true, removed: await removeOwnedSubscription(getDb(), body, null) }
  })
  .build()
