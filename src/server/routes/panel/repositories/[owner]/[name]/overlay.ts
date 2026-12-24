import { drizzle } from 'drizzle-orm/node-postgres'
import { route } from 'loopzero/server/define'
import { z } from 'zod'
import { getDb, getPool } from '../../../../../db'
import * as schema from '../../../../../db/schema'
import { proposalSchema } from '../../../../../factory/overlay'
import { proposeAdjustment, decideAdjustment } from '../../../../../factory/overlay-store'
import { refusal } from '../../../../../panel/deps'
import { ownerOnly } from '../../../../../panel/policy'
import { overlayView } from '../../../../../panel/repository-overlay'

const params = z.object({ owner: z.string().max(100), name: z.string().max(100) })
export const GET = route()
  .policy(ownerOnly)
  .params(params)
  .handler(async ({ params: p }) => {
    try {
      return await overlayView(getDb(), p.owner + '/' + p.name)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()

export const POST = route()
  .policy(ownerOnly)
  .params(params)
  .body(
    z.union([
      z.strictObject({ action: z.literal('propose'), proposal: proposalSchema }),
      z.strictObject({ action: z.enum(['apply', 'undo']), id: z.number().int().positive() }),
    ]),
  )
  .handler(async ({ params: p, body, ctx }) => {
    const name = p.owner + '/' + p.name
    try {
      if (body.action !== 'propose') {
        const { id, state } = await decideAdjustment(getDb(), name, body.id, body.action)
        return { id, state }
      }
      const client = await getPool().connect()
      try {
        const { id, state } = await proposeAdjustment(
          drizzle(client, { schema }),
          name,
          { ...body.proposal, proposer: 'person' },
          (revision) =>
            ctx.queue.enqueueInTransaction(
              client,
              'evaluate-configuration',
              { id: revision },
              { idempotencyKey: 'configuration-' + revision },
            ),
        )
        return { id, state }
      } finally {
        client.release()
      }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
