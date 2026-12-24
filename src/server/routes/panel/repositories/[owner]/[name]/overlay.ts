import { drizzle } from 'drizzle-orm/node-postgres'
import { route } from 'loopzero/server/define'
import { z } from 'zod'
import { getPool } from '../../../../../db'
import * as schema from '../../../../../db/schema'
import { overlayAction, ownerAdjustment } from '../../../../../factory/overlay-store'
import { refusal } from '../../../../../panel/deps'
import { ownerOnly } from '../../../../../panel/policy'

export const POST = route()
  .policy(ownerOnly)
  .params(z.object({ owner: z.string().max(100), name: z.string().max(100) }))
  .body(overlayAction)
  .handler(async ({ params, body, ctx }) => {
    const client = await getPool().connect()
    try {
      const row = await ownerAdjustment(
        drizzle(client, { schema }),
        params.owner + '/' + params.name,
        body,
        (id) =>
          ctx.queue.enqueueInTransaction(
            client,
            'evaluate-configuration',
            { id },
            { idempotencyKey: 'configuration-' + id },
          ),
      )
      return { id: row.id, state: row.state, outcome: row.outcome }
    } catch (error) {
      return refusal(error)
    } finally {
      client.release()
    }
  })
  .build()
