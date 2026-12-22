import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { isSubscribed } from '../../../push/store'
import { pushPerson } from '../push'

/**
 * Whether this browser is subscribed as the signed-in person's device: a browser shared with another sign-in holds
 * a subscription that is not theirs.
 */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(z.object({ endpoint: PushEndpoint }))
  .handler(async ({ body, ctx }) => {
    try {
      return { subscribed: await isSubscribed(getDb(), body.endpoint, pushPerson(ctx)) }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
