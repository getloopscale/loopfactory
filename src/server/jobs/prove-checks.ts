import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { getDb } from '../db'
import {
  logStopped,
  STOPPED_DELIVERIES,
  redelivered,
  WORKER_STOPPED,
} from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import { effectiveEnv } from '../factory/settings'
import { proofDeps } from '../panel/deps'
import { failStoppedProof, runProof } from '../panel/prove'

export default defineJob('prove-checks', {
  // A job queued before proofs had a kind has none, and is for the repository's checks.
  input: z.object({
    repository: z.string().max(201),
    at: z.string().max(40),
    kind: z.enum(['checks', 'integration']).optional(),
  }),
  // A proof that could not run says so on the repository, and the owner asks for it again. Running it a
  // second time on its own would start another sandbox for a proposal that may have been replaced.
  maxAttempts: STOPPED_DELIVERIES,
  async handler({ input, extendLease, attempt }) {
    // The worker that ran this job stopped: the proof fails with that reason instead of a second sandbox running it.
    if (redelivered(attempt)) {
      const failed = await failStoppedProof(getDb(), input, WORKER_STOPPED)
      logStopped('prove-checks', attempt, input, { failed })
      return
    }
    // The lease is two minutes and the checks may take the whole life of a sandbox: renew it meanwhile.
    await withLeaseHeartbeat(extendLease, async () => {
      await runProof(proofDeps(await effectiveEnv(getDb())), input)
      console.log(JSON.stringify({ event: 'checks_proof_finished', ...input }))
    })
  },
})
