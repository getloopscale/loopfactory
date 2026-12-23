import { route } from 'loopzero/server/define'

import { getDb } from '../../../db'
import { refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'
import { verifyDevice } from '../../../push/store'
import { SubscribeBody } from '../../panel/push/subscribe'
import { pushPerson } from '../push'

/**
 * Whether this browser is subscribed as the signed-in person's device: a browser shared with another sign-in holds
 * a subscription that is not theirs. A device another sign-in holds is removed as it is asked about with its keys (`verifyDevice`): the
 * browser that has them is not that sign-in's any more.
 */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(SubscribeBody)
  .handler(async ({ body, ctx }) => {
    try {
      return { subscribed: await verifyDevice(getDb(), body, pushPerson(ctx)) }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
