import { createGithubApi, NEEDS_A_PERSON, type GithubApi } from '../github/pulls'
import type { task } from '../db/schema'
import type { ReviewVerdict } from './review'
import { errorMessage } from './error-message'
import { plain } from './public-text'
import { integrationBranch } from './branches'
import { HELD_FOR_A_PERSON } from './failure-reasons'
import { deliverPreRelease, describeDelivery } from './integration'
import { itemRef } from './item-ref'
import { pendingEvaluation, type EvaluationInput } from './merge-task'
import { holdPullRequest } from './pull-request-hold'
import { loadRepoConfig } from './repo-config'
import { handoffComment } from './run-support'
import type { RunTaskDeps } from './run-types'
import { enterStage } from './stages'
import type { Evaluation } from './evaluation-runner'

/** Both a run and an evaluation leave a draft, the review on its commit and a link on the issue. */
export async function draftHandoff(
  deps: RunTaskDeps,
  api: GithubApi,
  token: string,
  row: typeof task.$inferSelect,
  work: {
    branch: string
    sha: string
    base: string
    title: string
    issueTitle: string
    pullRequestBody: string
    reviewRecord: string
    review: ReviewVerdict
    headline: string
    reason: string
    untrusted: boolean
    attempts: number
    costUsd: number
    agentSummary: string
  },
) {
  const { repository, issueNumber, id: taskId } = row
  const { sha, headline, reason, untrusted } = work
  const pull = await api.openPullRequest(repository, token, {
    head: work.branch,
    base: work.base,
    draft: true,
    title: NEEDS_A_PERSON + work.title,
    body: work.pullRequestBody,
  })
  await holdPullRequest(api, repository, token, pull.number, { draft: true }).catch(
    (error: unknown) => {
      if (!/^GitHub answered 404\b/.test(errorMessage(error))) throw error
    },
  )
  await api
    .postPullRequestReview(repository, token, pull.number, { sha, body: work.reviewRecord })
    .catch((error: unknown) => {
      console.log(
        JSON.stringify({
          event: 'review_not_recorded',
          taskId,
          number: pull.number,
          error: errorMessage(error),
        }),
      )
    })
  const { findings, summary } = work.review
  await api.commentOnIssue(
    repository,
    token,
    issueNumber,
    handoffComment({
      taskId,
      facts: {
        stage: 'handoff',
        headSha: sha,
        mergedSha: row.mergedSha,
        resolvedSha: row.resolvedSha,
        draft: true,
      },
      headline,
      reason,
      pullRequestUrl: pull.url,
      findings,
      summary,
      untrusted,
    }),
  )
  const handed = await deliverPreRelease(
    { db: deps.db, api },
    {
      taskId,
      repository,
      token,
      issueNumber,
      item: itemRef(row),
      title: work.issueTitle,
      sha,
      pullRequestUrl: pull.url,
      attempts: work.attempts,
      costUsd: work.costUsd,
      agentSummary: work.agentSummary,
    },
  )
  return { pull, handed }
}

export async function evaluationHandoff(
  deps: RunTaskDeps,
  input: EvaluationInput,
  result: Evaluation,
  report: string,
) {
  const pending = await pendingEvaluation(deps.db, input)
  if (!pending) return
  const { row, work, evaluation } = pending
  const { taskId, sha } = input
  const { repository } = row
  const { token } = await deps.github.installationToken(repository)
  const api = deps.githubApi ?? createGithubApi()
  const repo = await loadRepoConfig(deps.db, repository)
  const reason = `${HELD_FOR_A_PERSON}: ${result.passed ? 'the trial evaluation passed' : plain(result.reasons.join(', '))}. Review the evaluation of ${plain(evaluation.paths.join(', '))} and merge the pull request yourself when satisfied`
  if (!(await pendingEvaluation(deps.db, input))) return
  const { pull, handed } = await draftHandoff(deps, api, token, row, {
    ...work,
    base: integrationBranch(repo),
    reason,
    headline: 'The reviewer approved this, and it waits for a person',
    review: evaluation.review,
    untrusted: evaluation.untrusted,
    pullRequestBody: [work.pullRequestBody, report, reason].join('\n\n'),
    reviewRecord: [work.reviewRecord, report].join('\n\n'),
  })
  const { findings } = evaluation.review
  await deps.db.transaction(async (tx) => {
    if (!(await pendingEvaluation(tx as never, input, true))) return
    await enterStage(
      tx,
      taskId,
      'handoff',
      {
        branch: work.branch,
        sha,
        reason,
        cause: 'agent_configuration',
        evaluation: result,
        pullRequestUrl: pull.url,
        findings,
        costUsd: work.costUsd,
        attempts: work.attempts,
        change: work.change,
        risk: work.risk,
        ...describeDelivery(handed),
      },
      { pullRequestUrl: pull.url },
    )
  })
}
