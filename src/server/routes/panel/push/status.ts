import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { verifyDevice } from '../../../push/store'

/**
 * Whether this browser is subscribed as the owner's device: a person who signed in on the same browser may hold its
 * subscription now (#1196). A device another sign-in holds is removed as it is asked about (`verifyDevice`): the browser is
 * not theirs any more.
 */
export const POST = route()
  .policy(ownerOnly)
  .body(z.object({ endpoint: PushEndpoint }))
  .handler(async ({ body }) => ({
    subscribed: await verifyDevice(getDb(), body.endpoint, null),
  }))
  .build()
