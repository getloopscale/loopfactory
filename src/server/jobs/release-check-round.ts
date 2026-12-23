import { defineJob, NonRetryableError } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import { ROUND_LIMIT_MS, roundExpired } from '../release-check/decide'
import { roundAlreadyRetried, roundProgress } from '../release-check/facts'
import { roundDeps } from '../release-check/deps'
import { runRound } from '../release-check/runner'
import { LOCK_SECONDS, withLeaseHeartbeat } from '../factory/lease'
import { effectiveEnv } from '../factory/settings'

/**
 * Runs one release check round to its end (`release-check/runner.ts`). A second delivery goes on from the
 * journeys that have not ended, so a worker that stopped costs the passes it was in and no more.
 */
export default defineJob('release-check-round', {
  input: z.object({ roundId: z.number().int().positive() }),
  // Allow a lost lease on every restart within the round lifetime.
  maxAttempts: 2 + Math.ceil(ROUND_LIMIT_MS / (LOCK_SECONDS * 1000)),
  async handler({ input, extendLease, attempt }) {
    try {
      if (attempt > 1) {
        const { round } = await roundProgress(getDb(), input.roundId)
        if (round.state !== 'running' || roundExpired(round.startedAt, new Date())) return
      }
      // A round is hours of agent passes and the lease is two minutes: renew it meanwhile.
      await withLeaseHeartbeat(extendLease, async () => {
        const settled = await runRound(
          roundDeps(await effectiveEnv(getDb()), input.roundId, attempt > 1),
          input.roundId,
        )
        console.log(JSON.stringify({ event: 'release_check_round_ended', ...input, ...settled }))
      })
    } catch (error) {
      // The additional deliveries are for lost leases. Keep the original retry limit for errors.
      if (attempt > 1 && (await roundAlreadyRetried(getDb(), input.roundId, attempt)))
        throw new NonRetryableError(error instanceof Error ? error.message : String(error))
      throw error
    }
  },
})
