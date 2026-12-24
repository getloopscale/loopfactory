import { NEEDS_A_PERSON, pullRequestMismatch, type GithubApi } from '../github/pulls'
import type { task } from '../db/schema'
import { holdPullRequest } from './pull-request-hold'
import { handoffComment } from './run-support'
import type { MergeDetail } from './merge-task'

export function evaluationMode(env: NodeJS.ProcessEnv): 'auto' | 'trial' | 'off' {
  const mode = env.FACTORY_EVALUATION_MODE
  return mode === 'auto' || mode === 'off' ? mode : 'trial'
}

// The task may never have recorded the URL of a pull opened by an earlier run.
export async function evaluationPull(
  api: GithubApi,
  repo: string,
  token: string,
  branch: string,
  base: string,
) {
  const pulls = await api.openPullRequestsBetween(repo, token, branch, base)
  return pulls.find(
    (pull) => pull.headRef === branch && !pullRequestMismatch(pull, { repository: repo, base }),
  )
}

// Even if GitHub cannot read the pull or disable auto-merge, try to block
// integration immediately. Both operations must succeed before handover.
export async function holdEvaluation(api: GithubApi, repo: string, token: string, number: number) {
  const pull = await holdPullRequest(api, repo, token, number, { draft: false }).catch(
    async (error: unknown) => {
      await api.convertToDraft(repo, token, number)
      throw error
    },
  )
  if (!pull.merged && pull.state === 'open' && !pull.draft)
    await api.convertToDraft(repo, token, number)
}

export async function evaluationDraft(
  api: GithubApi,
  token: string,
  row: typeof task.$inferSelect,
  base: string,
  work: MergeDetail,
  reason: string,
  remember: (url: string) => Promise<void>,
) {
  const repo = row.repository
  let publicationError: string | undefined
  const pull = await api
    .openPullRequest(repo, token, {
      head: work.branch,
      base,
      title: NEEDS_A_PERSON + work.title,
      draft: true,
      body: work.pullRequestBody + '\n\n' + reason,
    })
    .catch(async (error: unknown) => {
      const existing = await evaluationPull(api, repo, token, work.branch, base)
      if (!existing) throw error
      publicationError =
        'The pull request could not be secured by opening a draft. The existing pull was held separately.'
      return existing
    })
  const mismatch = pullRequestMismatch(pull, { repository: repo, base })
  if (mismatch) throw new Error(mismatch)
  await remember(pull.url)
  await holdEvaluation(api, repo, token, pull.number)
  const failed = () => {
    publicationError = 'Could not post the evaluation review or comment'
  }
  // GitHub keeps the old description when openPullRequest finds an existing pull.
  if (pull.draft !== undefined)
    await api.commentOnIssue(repo, token, pull.number, reason).catch(failed)
  if (work.reviewRecord)
    await api
      .postPullRequestReview(repo, token, pull.number, { sha: work.sha, body: work.reviewRecord })
      .catch(failed)
  await api
    .commentOnIssue(
      repo,
      token,
      row.issueNumber,
      handoffComment({
        taskId: row.id,
        facts: {
          stage: 'handoff',
          headSha: work.sha,
          mergedSha: row.mergedSha,
          resolvedSha: row.resolvedSha,
          draft: true,
        },
        headline: 'The agent configuration needs review',
        reason,
        pullRequestUrl: pull.url,
        findings: [],
        summary: work.agentSummary,
        untrusted: true,
      }),
    )
    .catch(failed)
  return { url: pull.url, publicationError }
}
