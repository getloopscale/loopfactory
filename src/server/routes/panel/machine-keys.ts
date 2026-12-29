import { route } from 'loopzero/server/define'
import { z } from 'zod'

import {
  MACHINE_KEY_MAX_DAYS,
  MACHINE_KEY_SCOPES,
  type MachineKeyCreated,
  type MachineKeysView,
} from '../../../shared/panel'
import { getDb } from '../../db'
import { insertKey, listKeys } from '../../panel/machine-key-store'
import { MachineKeyError, mintKey } from '../../panel/machine-keys'
import { actorOf } from '../../panel/people'
import { ownerSession } from '../../panel/policy'

/** The machine keys (#1756), for the owner signed in with an account: names, scopes and dates, never a value. */
export const GET = route()
  .policy(ownerSession)
  .handler(async (): Promise<MachineKeysView> => ({ keys: await listKeys(getDb()) }))
  .build()

/**
 * Creates a key. This answer is the only one that ever holds its value: the factory stores only its hash, and the
 * answer is never cached.
 */
export const POST = route()
  .policy(ownerSession)
  .body(
    z.object({
      name: z.string().trim().min(1).max(80),
      scope: z.enum(MACHINE_KEY_SCOPES),
      days: z.number().int().min(1).max(MACHINE_KEY_MAX_DAYS),
    }),
  )
  .handler(async ({ body, ctx }) => {
    let minted: ReturnType<typeof mintKey>
    try {
      minted = mintKey(body, actorOf(ctx))
    } catch (error) {
      if (error instanceof MachineKeyError)
        return Response.json({ error: 'invalid_key', message: error.message }, { status: 400 })
      throw error
    }
    const machineKey = await insertKey(getDb(), minted.row)
    const created: MachineKeyCreated = { key: minted.key, machineKey }
    return Response.json(created, { status: 201, headers: { 'cache-control': 'no-store' } })
  })
  .build()
