import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { revokeKey } from '../../../panel/machine-key-store'
import { actorOf } from '../../../panel/people'
import { ownerSession } from '../../../panel/policy'

/** Revokes a machine key (#1756): it answers 401 from the next request, and its row stays with who revoked it. */
export const DELETE = route()
  .policy(ownerSession)
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .handler(async ({ params, ctx }) => {
    if (!(await revokeKey(getDb(), params.id, actorOf(ctx))))
      return Response.json({ error: 'not_found', message: 'no such key' }, { status: 404 })
    return { ok: true }
  })
  .build()
