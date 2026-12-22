import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { businessRound } from '../../../panel/business-board'
import { roles } from '../../../panel/policy'

/** The journeys of a passed Release check round, for a PM. Its screenshots stay owner-only. */
export const GET = route()
  .policy(roles('pm'))
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .handler(async ({ params }) => {
    const round = await businessRound(getDb(), params.id)
    return round ?? Response.json({ error: 'not_found' }, { status: 404 })
  })
  .build()
