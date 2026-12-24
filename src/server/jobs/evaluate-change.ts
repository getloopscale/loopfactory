import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'
import { getDb } from '../db'
import { evaluate } from '../evals/evaluation'
import { githubAppFromEnv } from '../factory/deps'
import { evaluateChange, evaluationMode } from '../factory/evaluate-change'
import { withLeaseHeartbeat } from '../factory/lease'

export default defineJob('evaluate-change', {
  input: z.object({
    taskId: z.number().int().positive(),
    eventId: z.number().int().positive(),
    sha: z.string().min(7).max(64),
  }),
  maxAttempts: 2,
  async handler({ input, attempt, signal, extendLease }) {
    await withLeaseHeartbeat(extendLease, () =>
      evaluateChange(
        { db: getDb(), github: githubAppFromEnv() },
        input,
        async (repo, { work, evaluation }) =>
          attempt > 1
            ? { reasons: ['The evaluation worker stopped'], costNotes: [] }
            : evaluate(
                repo,
                work.sha,
                evaluation.paths,
                signal,
                evaluation.base,
                evaluation.mode === 'trial' || evaluationMode(process.env) === 'trial',
              ),
        signal,
      ),
    )
  },
})
