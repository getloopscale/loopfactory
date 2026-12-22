import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { removeOwnedSubscription } from '../../../push/store'
import { pushPerson } from '../push'

/** Removes this browser's subscription, only when it is the signed-in person's own device. */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(z.object({ endpoint: PushEndpoint }))
  .handler(async ({ body, ctx }) => {
    try {
      await removeOwnedSubscription(getDb(), { endpoint: body.endpoint }, pushPerson(ctx))
      return { ok: true }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
