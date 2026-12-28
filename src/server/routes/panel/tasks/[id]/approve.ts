import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { actionDeps, refusal } from '../../../../panel/deps'
import { ownerOnly } from '../../../../panel/policy'
import { approve } from '../../../../panel/actions'

export const POST = route()
  .policy(ownerOnly)
  .params(z.object({ id: z.coerce.number().int().positive() }))
  // The commit the person saw: a head that moved since is refused (#1685).
  .body(z.object({ sha: z.string().min(1).max(64).optional() }).optional())
  .handler(async ({ params, body }) => {
    try {
      return await approve(actionDeps(), params.id, body?.sha)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
