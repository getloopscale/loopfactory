import { createGithubApi, NEEDS_A_PERSON, type GithubApi } from '../github/pulls'
import type { Database } from '../db'
import { eq } from 'drizzle-orm'
import { stageEvent, type task } from '../db/schema'
import type { ReviewVerdict } from './review'
import { errorMessage } from './error-message'
import { plain } from './public-text'
import { integrationBranch } from './branches'
import { HELD_FOR_A_PERSON } from './failure-reasons'
import { deliverPreRelease, describeDelivery } from './integration'
import { itemRef } from './item-ref'
import { pendingEvaluation, type EvaluationInput, type PendingEvaluation } from './merge-task'
import { holdPullRequest } from './pull-request-hold'
import { loadRepoConfig } from './repo-config'
import { handoffComment } from './run-support'
import type { RunTaskDeps } from './run-types'
import { enterStage } from './stages'
import type { Evaluation } from './evaluation-runner'

type Progress = NonNullable<PendingEvaluation['delivery']>

/** Keep successful delivery steps with this evaluation, so a retry resumes at the first missing one. */
async function checkpoint(db: Database, input: EvaluationInput, delivery: Progress) {
  await db.transaction(async (tx) => {
    const pending = await pendingEvaluation(tx as never, input, true)
    if (!pending) throw new Error('The task left this evaluation')
    await tx
      .update(stageEvent)
      .set({
        detail: {
          ...pending.work,
          evaluation: { ...pending.evaluation, delivery },
        },
      })
      .where(eq(stageEvent.id, input.eventId))
  })
}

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
    pending?: { input: EvaluationInput; delivery?: Progress }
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
      if (work.pending || !/^GitHub answered 404\b/.test(errorMessage(error))) throw error
    },
  )
  const previous = work.pending?.delivery
  const step = previous?.url === pull.url ? previous.step : undefined
  const saved = async (step: Progress['step']) => {
    if (work.pending) await checkpoint(deps.db, work.pending.input, { url: pull.url, step })
  }
  if (!step) await saved('draft')
  if (!step || step === 'draft') {
    await api
      .postPullRequestReview(repository, token, pull.number, { sha, body: work.reviewRecord })
      .catch((error: unknown) => {
        if (work.pending) throw error
        console.log(
          JSON.stringify({
            event: 'review_not_recorded',
            taskId,
            number: pull.number,
            error: errorMessage(error),
          }),
        )
      })
    await saved('review')
  }
  if (step !== 'comment') {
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
    await saved('comment')
  }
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
  const { repository } = row
  const { token } = await deps.github.installationToken(repository)
  const api = deps.githubApi ?? createGithubApi()
  const repo = await loadRepoConfig(deps.db, repository)
  const outcome = result.passed ? 'the trial evaluation passed' : plain(result.reasons.join(', '))
  const next = result.passed
    ? 'Merge the pull request yourself when satisfied.'
    : 'Resolve the failure and run pnpm evals:check on the approved commit before merging.'
  const reason = `${HELD_FOR_A_PERSON}: ${outcome.replace(/\.$/, '')}. Review the evaluation of ${plain(evaluation.paths.join(', '))}. ${next}`
  if (!(await pendingEvaluation(deps.db, input))) return
  const { pull, handed } = await draftHandoff(deps, api, token, row, {
    ...work,
    pending: { input, delivery: evaluation.delivery },
    base: integrationBranch(repo),
    reason,
    headline: 'The reviewer approved this, and it waits for a person',
    review: evaluation.review,
    untrusted: evaluation.untrusted,
    pullRequestBody: [work.pullRequestBody, report, reason].join('\n\n'),
    reviewRecord: [work.reviewRecord, report].join('\n\n'),
  })
  await settleHandoff(deps.db, input, reason, result, {
    pullRequestUrl: pull.url,
    ...describeDelivery(handed),
  })
}

/** A missing configuration or exhausted delivery still leaves the owner the evidence and branch. */
export async function localHandoff(
  db: Database,
  input: EvaluationInput,
  message: string,
  evidence?: Evaluation,
) {
  const pending = await pendingEvaluation(db, input)
  if (!pending) return
  const result = evidence ??
    pending.work.evaluationResult ?? {
      passed: false,
      reasons: [message],
      costNotes: [],
    }
  const reason = `${HELD_FOR_A_PERSON}: ${message}. Check the host settings and GitHub access, then review ${plain(pending.work.branch)} at ${input.sha} and run pnpm evals:check before merging.`
  await settleHandoff(db, input, reason, result, {
    deliveryError: message,
    pullRequestUrl: pending.evaluation.delivery?.url,
  })
}

async function settleHandoff(
  db: Database,
  input: EvaluationInput,
  reason: string,
  result: Evaluation,
  delivery: { pullRequestUrl?: string; deliveryError?: string },
) {
  await db.transaction(async (tx) => {
    const current = await pendingEvaluation(tx as never, input, true)
    if (!current) return
    const { work, evaluation } = current
    await enterStage(
      tx,
      input.taskId,
      'handoff',
      {
        branch: work.branch,
        sha: input.sha,
        reason,
        cause: 'agent_configuration',
        evaluation: result,
        findings: evaluation.review.findings,
        costUsd: work.costUsd,
        attempts: work.attempts,
        change: work.change,
        risk: work.risk,
        ...delivery,
      },
      delivery.pullRequestUrl ? { pullRequestUrl: delivery.pullRequestUrl } : {},
    )
  })
}
