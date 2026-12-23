import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'

import { failStoppedPlan, runPlan } from '../factory/plan'
import { getDb } from '../db'
import { planDeps } from '../factory/plan-deps'
import { effectiveEnv } from '../factory/settings'
import { withLeaseHeartbeat } from '../factory/lease'
import {
  logStopped,
  STOPPED_DELIVERIES,
  redelivered,
  WORKER_STOPPED,
} from '../factory/job-redelivery'

export default defineJob('plan-run', {
  input: z.object({ planId: z.number().int().positive() }),
  // A plan that fails says so on the plan. Running it again would spend the agent's budget on the
  // same goal, so the owner asks again from the panel instead.
  maxAttempts: STOPPED_DELIVERIES,
  async handler({ input, extendLease, attempt }) {
    // The worker that ran this job stopped: the plan fails with that reason instead of a second planner running.
    if (redelivered(attempt)) {
      const failed = await failStoppedPlan(getDb(), input.planId, WORKER_STOPPED)
      logStopped('plan-run', attempt, { planId: input.planId }, { failed })
      return
    }
    await withLeaseHeartbeat(extendLease, async () => {
      await runPlan(planDeps(await effectiveEnv(getDb())), input.planId)
      console.log(JSON.stringify({ event: 'plan_finished', planId: input.planId }))
    })
  },
})
