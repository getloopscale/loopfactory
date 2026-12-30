import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'
import { getDb } from '../db'
import { evaluateChange } from '../evals/evaluate-change'
import { githubAppFromEnv } from '../factory/deps'
import { deliveredJob } from '../factory/job-holder'
import { GUARDED_ATTEMPTS, redelivered } from '../factory/job-redelivery'
import { withLeaseHeartbeat } from '../factory/lease'
import { createGithubApi } from '../github/pulls'

export default defineJob('evaluate-change', {
  input: z.object({
    taskId: z.number().int().positive(),
    eventId: z.number().int().positive(),
    sha: z.string().regex(/^[0-9a-f]{40}$/),
  }),
  maxAttempts: GUARDED_ATTEMPTS,
  async handler({ input, attempt, extendLease, signal }) {
    await withLeaseHeartbeat(extendLease, async () => {
      const api = createGithubApi()
      const token = async (repo: string) => (await githubAppFromEnv().installationToken(repo)).token
      const jobId = await deliveredJob(getDb(), 'evaluate-change', input, attempt)
      const notice = await evaluateChange(
        getDb(),
        input,
        signal,
        redelivered(attempt),
        { api, token },
        undefined,
        jobId,
      )
      if (!notice) return
      const { repository, issueNumber, comment } = notice
      await api.commentOnIssue(repository, await token(repository), issueNumber, comment)
    })
  },
})
