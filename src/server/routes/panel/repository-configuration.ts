import { drizzle } from 'drizzle-orm/node-postgres'
import { route } from 'loopzero/server/define'
import { z } from 'zod'
import { getDb, getPool } from '../../db'
import * as schema from '../../db/schema'
import { refusal } from '../../panel/deps'
import { ownerOnly } from '../../panel/policy'
import {
  changeSchema,
  configurationView,
  saveConfiguration,
} from '../../panel/repository-configuration'

export const GET = route()
  .policy(ownerOnly)
  .query(
    z.object({
      repository: z.string().max(201).optional(),
      section: z.enum(['instructions', 'triggers']),
    }),
  )
  .handler(async ({ query }) => {
    try {
      return await configurationView(getDb(), query.section, query.repository)
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
export const POST = route()
  .policy(ownerOnly)
  .body(changeSchema)
  .handler(async ({ body, ctx }) => {
    const client = await getPool().connect()
    try {
      return await saveConfiguration(drizzle(client, { schema }), body, (id) =>
        ctx.queue.enqueueInTransaction(
          client,
          'evaluate-configuration',
          { id },
          { idempotencyKey: `configuration-${id}` },
        ),
      )
    } catch (error) {
      return refusal(error)
    } finally {
      client.release()
    }
  })
  .build()
