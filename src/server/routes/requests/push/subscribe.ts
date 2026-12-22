import { route } from 'loopzero/server/define'

import { getDb } from '../../../db'
import { refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'
import { pushConfig } from '../../../push/config'
import { subscribeDevice } from '../../../push/pass'
import { SubscribeBody } from '../../panel/push/subscribe'
import { pushPerson } from '../push'

/**
 * Keeps this browser's subscription as the signed-in person's device (#1196). A browser another sign-in subscribed
 * becomes this person's, and hears nothing of what the other one was told.
 */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(SubscribeBody)
  .handler(async ({ body, request, ctx }) => {
    try {
      const person = pushPerson(ctx)
      if (!pushConfig()) return Response.json({ configured: false }, { status: 409 })
      const userAgent = request.headers.get('user-agent') ?? undefined
      const row = await subscribeDevice(getDb(), body, userAgent, person)
      return { configured: true, id: row.id }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
