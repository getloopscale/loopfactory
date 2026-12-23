import { route } from 'loopzero/server/define'
import { z } from 'zod'
import { getDb } from '../../../../../db'
import { refusal } from '../../../../../panel/deps'
import { changeOverlay, overlayRequest } from '../../../../../panel/overlay'
import { ownerOnly } from '../../../../../panel/policy'

export const POST = route()
  .policy(ownerOnly)
  .params(z.object({ owner: z.string().max(100), name: z.string().max(100) }))
  .body(overlayRequest)
  .handler(async ({ params, body }) => {
    try {
      return await changeOverlay(getDb(), params.owner + '/' + params.name, body)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
