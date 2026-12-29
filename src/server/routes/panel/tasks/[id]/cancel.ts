import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { cancelTask } from '../../../../panel/actions'
import { actionDeps, refusal } from '../../../../panel/deps'
import { ownerOnly } from '../../../../panel/policy'

/** The owner ends a handed-over or failed task as not done, saying why (#1732). */
export const POST = route()
  .policy(ownerOnly)
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .body(z.object({ note: z.string().min(1).max(4000) }))
  .handler(async ({ params, body }) => {
    try {
      return await cancelTask(actionDeps(), params.id, body.note)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
