import { drizzle } from 'drizzle-orm/node-postgres'
import { route } from 'loopzero/server/define'
import { z } from 'zod'
import { getDb, getPool } from '../../db'
import * as schema from '../../db/schema'
import { propose, ownerAction } from '../../overlay/adjustments'
import { ActionRefused } from '../../panel/actions'
import { ownerOnly } from '../../panel/policy'

const repository = z.string().min(1).max(201)
export const POST = route()
  .policy(ownerOnly)
  .body(
    z.discriminatedUnion('action', [
      z.strictObject({ repository, action: z.literal('propose'), proposal: z.unknown() }),
      z.strictObject({
        repository,
        action: z.enum(['apply', 'undo']),
        id: z.int32().positive(),
      }),
    ]),
  )
  .handler(async ({ body, ctx }) => {
    try {
      if (body.action !== 'propose') {
        const { id, state, reason } = await ownerAction(
          getDb(),
          body.repository,
          body.id,
          body.action,
        )
        return { id, state, reason }
      }
      const client = await getPool().connect()
      try {
        const { id, state, reason } = await propose(
          drizzle(client, { schema }),
          body.repository,
          'person',
          body.proposal,
          (revision) =>
            ctx.queue.enqueueInTransaction(
              client,
              'evaluate-configuration',
              { id: revision },
              { idempotencyKey: 'configuration-' + revision },
            ),
        )
        return { id, state, reason }
      } finally {
        client.release()
      }
    } catch (error) {
      if (error instanceof z.ZodError) {
        const code = error.issues.some((issue) => issue.path[0] === 'evidence')
          ? 'invalidEvidence'
          : 'invalidProposal'
        return Response.json({ error: code }, { status: 400 })
      }
      if (error instanceof ActionRefused)
        return Response.json({ error: error.message }, { status: 409 })
      throw error
    }
  })
  .build()
