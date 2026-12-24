import { NEEDS_A_PERSON, pullRequestMismatch, type GithubApi } from '../github/pulls'
import type { task } from '../db/schema'
import { holdPullRequest, pullRequestNumber } from './pull-request-hold'
import { handoffComment } from './run-support'
import type { MergeDetail } from './merge-task'

export function evaluationMode(env: NodeJS.ProcessEnv): 'auto' | 'trial' | 'off' {
  const mode = env.FACTORY_EVALUATION_MODE
  return mode === 'auto' || mode === 'off' ? mode : 'trial'
}

export class UnknownEvaluationPull extends Error {
  constructor() {
    super('Could not confirm the open pull request for evaluation')
  }
}

// The task may never have recorded the URL of a pull opened by an earlier run.
async function evaluationPull(
  api: GithubApi,
  repo: string,
  token: string,
  branch: string,
  base: string,
) {
  const pulls = await api.openPullRequestsBetween(repo, token, branch, base).catch(() => {
    throw new UnknownEvaluationPull()
  })
  return pulls.find(
    (pull) => pull.headRef === branch && !pullRequestMismatch(pull, { repository: repo, base }),
  )
}

// A recorded URL is a fallback only if it still names an open pull. A closed
// one cannot establish that there is no replacement when discovery failed.
export async function evaluationPullUrl(
  api: GithubApi,
  repo: string,
  token: string,
  branch: string,
  base: string,
  known: string | null,
) {
  try {
    const open = await evaluationPull(api, repo, token, branch, base)
    if (open) return open.url
    const number = pullRequestNumber(known)
    if (!number) return
    // An empty listing alone does not disprove an earlier open pull.
    const recorded = await api.readPullRequest(repo, token, number)
    if (recorded.state === 'open' && !recorded.merged) return recorded.url
  } catch (error) {
    // holdEvaluation checks the recorded pull before counting it as held.
    if (!known) throw error
    return known
  }
}

// Even if GitHub cannot read the pull or disable auto-merge, try to block
// integration immediately. Both operations must succeed before handover.
export async function holdEvaluation(
  api: GithubApi,
  repo: string,
  token: string,
  url: string,
  base: string,
) {
  const number = pullRequestNumber(url)
  if (!number) throw new UnknownEvaluationPull()
  const pull = await holdPullRequest(api, repo, token, number, { draft: false }).catch(
    async (error: unknown) => {
      await api.convertToDraft(repo, token, number)
      throw error
    },
  )
  if (pull.merged || pull.state !== 'open') throw new UnknownEvaluationPull()
  if (!pull.draft) await api.convertToDraft(repo, token, number)
  if (pull.baseRef !== base) throw new UnknownEvaluationPull()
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
  if (mismatch) throw new UnknownEvaluationPull()
  await remember(pull.url)
  await holdEvaluation(api, repo, token, pull.url, base)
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
