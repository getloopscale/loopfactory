import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../../db'
import { readShot } from '../../../../release-check/apply'
import { ownerOnly } from '../../../../panel/policy'

/**
 * One screenshot a release check agent kept, as it was taken. Owner only: an image is not redacted, so it is shown
 * here and nowhere else.
 */
export const GET = route()
  .policy(ownerOnly)
  .params(z.object({ id: z.coerce.number().int().positive() }))
  .handler(async ({ params }) => {
    const png = await readShot(getDb(), params.id)
    if (!png) return Response.json({ error: 'not_found' }, { status: 404 })
    return new Response(new Uint8Array(png), {
      headers: {
        'content-type': 'image/png',
        'cache-control': 'private, max-age=86400, immutable',
        'x-content-type-options': 'nosniff',
      },
    })
  })
  .build()
