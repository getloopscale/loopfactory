import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { KEY_PROVIDERS } from '../../../shared/panel'
import { getDb } from '../../db'
import { ownerOnly } from '../../panel/policy'
import { buildProgress, changeAccount } from '../../panel/provider-account'

export const GET = route()
  .policy(ownerOnly)
  .handler(async () => ({ progress: await buildProgress(getDb()) }))
  .build()

export const POST = route()
  .policy(ownerOnly)
  .body(
    z.object({
      provider: z.enum(KEY_PROVIDERS),
      key: z
        .string()
        .trim()
        .min(5)
        .max(4096)
        .regex(/^[!-~]+$/),
    }),
  )
  .handler(async ({ body, ctx }) => {
    try {
      return await changeAccount(body.provider, body.key, ctx?.queue)
    } catch {
      return { state: 'failed' as const }
    }
  })
  .build()
