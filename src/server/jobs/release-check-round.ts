import { defineJob, RetryLaterError } from 'loopzero/server/jobs'
import { z } from 'zod'

import { UNFINISHED_CLAIM_MS } from '../coordinator/file-once'
import { ROUND_LIMIT_MS } from '../release-check/decide'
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
  // Allow redelivery across a six-hour round with releases as often as every ten minutes.
  maxAttempts: Math.ceil(ROUND_LIMIT_MS / (10 * 60_000)) + 2,
  async handler({ input, extendLease, attempt }) {
    // A round is hours of agent passes and the lease is two minutes: renew it meanwhile.
    await withLeaseHeartbeat(extendLease, async () => {
      const settled = await runRound(
        roundDeps(await effectiveEnv(getDb()), input.roundId),
        input.roundId,
        attempt,
      )
      if (settled.state === 'running')
        throw new RetryLaterError(
          'A finding still awaits its issue claim',
          UNFINISHED_CLAIM_MS / 1000 + 1,
        )
      console.log(JSON.stringify({ event: 'release_check_round_ended', ...input, ...settled }))
    })
  },
})
