import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../../../../../db'
import { refusal } from '../../../../../../../panel/deps'
import { undoAdjustmentByOwner } from '../../../../../../../panel/overlay-adjustments'
import { ownerOnly } from '../../../../../../../panel/policy'

const params = z.object({
  owner: z.string().max(100),
  name: z.string().max(100),
  id: z.coerce.number().int().positive(),
})

/** The owner undoes an applied or kept overlay adjustment: the overlay goes back to the one before it (#1731). */
export const POST = route()
  .policy(ownerOnly)
  .params(params)
  .handler(async ({ params: p }) => {
    try {
      const undone = await undoAdjustmentByOwner(getDb(), `${p.owner}/${p.name}`, p.id)
      return undone ?? Response.json({ error: 'not_found' }, { status: 404 })
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
