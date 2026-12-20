import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { roundDeps } from '../dogfood/deps'
import { runRound } from '../dogfood/runner'
import { withLeaseHeartbeat } from '../factory/lease'
import { effectiveEnv } from '../factory/settings'

/**
 * Runs one dogfooding round to its end (`dogfood/runner.ts`). A second delivery goes on from the
 * journeys that have not ended, so a worker that stopped costs the passes it was in and no more.
 */
export default defineJob('dogfood-round', {
  input: z.object({ roundId: z.number().int().positive() }),
  maxAttempts: 2,
  async handler({ input, extendLease }) {
    // A round is hours of agent passes and the lease is two minutes: renew it meanwhile.
    await withLeaseHeartbeat(extendLease, async () => {
      const settled = await runRound(
        roundDeps(await effectiveEnv(getDb()), input.roundId),
        input.roundId,
      )
      console.log(JSON.stringify({ event: 'dogfood_round_ended', ...input, ...settled }))
    })
  },
})
