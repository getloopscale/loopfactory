import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../db'
import { personOf } from '../../../panel/business-board'
import { roles } from '../../../panel/policy'
import { PushEndpoint } from '../../../push/endpoint'
import { removeSubscription } from '../../../push/store'

export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(z.object({ endpoint: PushEndpoint }).strict())
  .handler(async ({ ctx, body }) => {
    const personId = personOf((ctx as { subject?: RouteSubject }).subject)
    if (personId === null) return Response.json({ error: 'Person required' }, { status: 403 })
    return { ok: (await removeSubscription(getDb(), body.endpoint, personId)).length > 0 }
  })
  .build()
