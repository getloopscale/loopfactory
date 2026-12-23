import { route } from 'loopzero/server/define'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { verifyDevice } from '../../../push/store'

import { SubscribeBody } from './subscribe'

/**
 * Whether this browser is subscribed as the owner's device: a person who signed in on the same browser may hold its
 * subscription now (#1196). A device another sign-in holds is removed as it is asked about with its keys (`verifyDevice`): the
 * browser that has them is not that sign-in's any more.
 */
export const POST = route()
  .policy(ownerOnly)
  .body(SubscribeBody)
  .handler(async ({ body }) => ({
    subscribed: await verifyDevice(getDb(), body, null),
  }))
  .build()
