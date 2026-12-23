import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'
import { evaluateChange } from '../factory/evaluate-change'
import { getDb } from '../db'
import { factoryDeps } from '../factory/deps'
import { localHandoff } from '../factory/evaluation-handoff'
import { waitForEvaluation } from '../factory/evaluation-runner'
import { pendingEvaluation } from '../factory/merge-task'
import { effectiveEnv } from '../factory/settings'
import { withLeaseHeartbeat } from '../factory/lease'

export default defineJob('evaluate-change', {
  input: z.object({
    taskId: z.number().int().positive(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    eventId: z.number().int().positive(),
  }),
  // A second delivery settles an interrupted evaluation without running the command again.
  maxAttempts: 2,
  async handler({ input, signal, extendLease, attempt }) {
    await withLeaseHeartbeat(extendLease, async () => {
      const db = getDb()
      if (!(await pendingEvaluation(db, input))) return
      let deps
      try {
        if (attempt > 1) await waitForEvaluation(process.cwd(), signal)
        if (!(await pendingEvaluation(db, input))) return
        deps = factoryDeps(await effectiveEnv(db))
      } catch {
        signal.throwIfAborted()
        await localHandoff(
          db,
          input,
          'The evaluation configuration could not be loaded. Verify the App key and evaluation host',
        )
        return
      }
      await evaluateChange(deps, input, signal, undefined, attempt)
    })
  },
})
