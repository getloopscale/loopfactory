import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { refusal } from '../../../panel/deps'
import { roles } from '../../../panel/policy'
import { setEveryRequest } from '../../../push/store'
import { pushPerson } from '../push'

/** A PM's choice (#1196): pushes for every request on the board, or only for their own. */
export const POST = route()
  .policy(roles('pm'))
  .body(z.object({ everyRequest: z.boolean() }))
  .handler(async ({ body, ctx }) => {
    try {
      await setEveryRequest(getDb(), pushPerson(ctx), body.everyRequest)
      return { everyRequest: body.everyRequest }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
