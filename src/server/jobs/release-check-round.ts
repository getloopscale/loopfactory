import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { roundDeps } from '../release-check/deps'
import { runRound } from '../release-check/runner'
import { withLeaseHeartbeat } from '../factory/lease'
import { effectiveEnv } from '../factory/settings'

/**
 * Runs one release check round to its end (`release-check/runner.ts`). A second delivery goes on from the
 * journeys that have not ended, so a worker that stopped costs the passes it was in and no more.
 */
export default defineJob('release-check-round', {
  input: z.object({ roundId: z.number().int().positive() }),
  maxAttempts: 2,
  async handler({ input, extendLease }) {
    // A round is hours of agent passes and the lease is two minutes: renew it meanwhile.
    await withLeaseHeartbeat(extendLease, async () => {
      const settled = await runRound(
        roundDeps(await effectiveEnv(getDb()), input.roundId),
        input.roundId,
      )
      console.log(JSON.stringify({ event: 'release_check_round_ended', ...input, ...settled }))
    })
  },
})
