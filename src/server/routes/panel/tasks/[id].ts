import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { taskDetail } from '../../../panel/queries'
import { sessionLink } from '../../../trace/search'

export const GET = route()
  .policy(ownerOnly)
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .handler(async ({ params }) => {
    const detail = await taskDetail(getDb(), params.id)
    if (!detail) return Response.json({ error: 'not_found' }, { status: 404 })
    return { ...detail, traceSessionUrl: sessionLink(params.id) }
  })
  .build()
