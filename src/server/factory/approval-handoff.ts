import { NEEDS_A_PERSON, type GithubApi } from '../github/pulls'
import type { task } from '../db/schema'
import { holdPullRequest } from './pull-request-hold'
import { handoffComment } from './run-support'
import type { MergeDetail } from './merge-task'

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
  const pull = await api.openPullRequest(repo, token, {
    head: work.branch,
    base,
    title: NEEDS_A_PERSON + work.title,
    draft: true,
    body: work.pullRequestBody + '\n\n' + reason,
  })
  await remember(pull.url)
  await holdPullRequest(api, repo, token, pull.number, { draft: true })
  let publicationError: string | undefined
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
