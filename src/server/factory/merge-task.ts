import { itemRef } from './item-ref'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import { getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { stageEvent, task } from '../db/schema'
import { createGithubApi, type GithubApi } from '../github/pulls'

import type { RiskAssessment } from '../../shared/panel'
import type { Evaluation } from './evaluation-runner'
import type { ReviewVerdict } from './review'
import type { ChangeFacts } from './change-size'
import { integrationBranch } from './branches'
import { errorMessage } from './error-message'
import {
  deliverPreRelease,
  describeDelivery,
  describeIntegration,
  integrate,
  releaseByMode,
  type ApprovedWork,
  type Integrated,
} from './integration'
import { AHEAD_OF_RUNS, jobBackend } from './job-backend'
import { loadRepoConfig } from './repo-config'
import type { RunResult, RunTaskDeps } from './run-types'
import { enterStageFrom, refuseUnlessRunMayRecord } from './stages'
import { outcome } from './transitions'

/**
 * What a run leaves in the `merge` stage once the review approved its work: everything the `merge-task` job
 * needs to open the pull request, integrate it and deliver it, so the job needs no sandbox.
 */
export type MergeDetail = {
  evaluationResult?: Evaluation
  branch: string
  /** The commit that was verified and reviewed, which the pull request is merged at. */
  sha: string
  attempts: number
  costUsd: number
  agentSummary: string
  /** The reviewer that approved it, who releases it in `auto` (`agent:<reviewer>`). */
  reviewer: string
  /** The pull request's title, and its squash commit's. */
  title: string
  /** The issue's title as the run read it, which names the pre-release. */
  issueTitle: string
  pullRequestBody: string
  /** The review to record on the pull request in GitHub (#1180); a task from before it was kept has none. */
  reviewRecord?: string
  /** The size of the change at the reviewed commit; a task from before it was measured has none. */
  change?: ChangeFacts
  /** The risk of the change at the reviewed commit (#470). */
  risk?: RiskAssessment | undefined
}

/** The change facts of the delivery, in the `done` event the indicators read. */
const changeOf = (detail: MergeDetail) => ({
  ...(detail.change ? { change: detail.change } : {}),
  ...(detail.risk ? { risk: detail.risk } : {}),
})

/** What the job did: the run's own result once it got that far, or why the task was not its to merge. */
export type MergeResult = RunResult | { status: 'skipped'; reason: string }

/**
 * Moves the task to `merge` and queues its `merge-task` job, in one transaction: a task never waits in
 * `merge` with no job to take it, and a job never exists for a stage that rolled back. The job's key is the
 * stage event, so approving the same commit again after a send-back queues a new job.
 */
export async function enterMerge(
  taskId: number,
  detail: MergeDetail,
  evaluationEvent?: number,
): Promise<void> {
  await queueApproved(taskId, detail, undefined, evaluationEvent)
}

export type EvaluationInput = { taskId: number; sha: string; eventId: number }
export type PendingEvaluation = {
  delivery?: { url: string; step: 'draft' | 'review' | 'comment' }
  mode: 'auto' | 'trial'
  paths: string[]
  untrusted: boolean
  review: ReviewVerdict
}

/** The latest event, even for a second approval of the same SHA, owns the continuation. */
export async function pendingEvaluation(db: Database, input: EvaluationInput, lock = false) {
  const query = db.select().from(task).where(eq(task.id, input.taskId))
  const [row] = await (lock ? query.for('update') : query)
  if (!row || outcome(row, 'evaluation_due').kind !== 'action' || row.headSha !== input.sha) return
  const [event] = await db
    .select()
    .from(stageEvent)
    .where(eq(stageEvent.taskId, input.taskId))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  const detail = event?.detail as (MergeDetail & { evaluation?: PendingEvaluation }) | undefined
  if (event?.id !== input.eventId || !detail?.evaluation || detail.sha !== input.sha) return
  const { evaluation, ...work } = detail
  return { row, work, evaluation }
}

/** First completed result wins. Keep it on the approval event before attempting GitHub delivery. */
export async function saveEvaluation(db: Database, input: EvaluationInput, result: Evaluation) {
  return db.transaction(async (tx) => {
    const pending = await pendingEvaluation(tx as never, input, true)
    if (!pending) return
    if (pending.work.evaluationResult)
      return { result: pending.work.evaluationResult, reused: true }
    await tx
      .update(stageEvent)
      .set({
        detail: { ...pending.work, evaluation: pending.evaluation, evaluationResult: result },
      })
      .where(eq(stageEvent.id, input.eventId))
    return { result, reused: false }
  })
}

export async function queueApproved(
  taskId: number,
  detail: MergeDetail,
  evaluation?: PendingEvaluation,
  evaluationEvent?: number,
) {
  const client = await getPool().connect()
  try {
    await drizzle(client, { schema }).transaction(async (tx) => {
      if (evaluationEvent !== undefined) {
        if (
          !(await pendingEvaluation(
            tx as never,
            { taskId, sha: detail.sha, eventId: evaluationEvent },
            true,
          ))
        )
          return
      } else await refuseUnlessRunMayRecord(tx as never, taskId)
      const stage = evaluation ? 'verify' : 'merge'
      const [event] = await tx
        .insert(stageEvent)
        .values({ taskId, stage, detail: evaluation ? { ...detail, evaluation } : detail })
        .returning({ id: stageEvent.id })
      await tx.update(task).set({ stage }).where(eq(task.id, taskId))
      await jobBackend().enqueueInTransaction(
        client,
        evaluation
          ? {
              name: 'evaluate-change',
              input: { taskId, sha: detail.sha, eventId: event.id },
              idempotencyKey: `evaluate-${event.id}`,
              concurrencyKey: 'host-evaluation',
              maxAttempts: 2,
            }
          : {
              name: 'merge-task',
              input: { taskId, sha: detail.sha },
              idempotencyKey: `merge-${event.id}`,
              ...AHEAD_OF_RUNS,
            },
      )
    })
  } finally {
    client.release()
  }
}

/** What the last `merge` stage of the task recorded, or nothing when it never entered one. */
export async function mergeDetailOf(
  db: Pick<RunTaskDeps['db'], 'select'>,
  taskId: number,
): Promise<MergeDetail | undefined> {
  const [event] = await db
    .select({ detail: stageEvent.detail })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'merge')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  return (event?.detail ?? undefined) as MergeDetail | undefined
}

/** Where a merge is, so a failure is recorded at the stage it happened in. */
type MergeState = { current: 'merge' | 'pr'; pullRequestUrl?: string }

/** The stages a merge job writes from: anything else (a cancel, above all) was written by someone else since. */
const MERGING = ['merge', 'pr'] as const

/** What the job returns when its task left the stage it was in while the job worked. */
const leftWhileMerging = (taskId: number, stage: string): MergeResult => ({
  status: 'skipped',
  reason: `task ${taskId} left ${stage} while its merge-task job ran`,
})

/** The task's stage now, read again before a step that cannot be undone. */
async function stageNow(db: RunTaskDeps['db'], taskId: number): Promise<string | undefined> {
  const [row] = await db.select({ stage: task.stage }).from(task).where(eq(task.id, taskId))
  return row?.stage
}

/**
 * The `merge-task` job: takes approved work that waits in `merge` to its pull request and the integration
 * branch, as the run did once the review approved it. A task that left `merge`, or whose merge is for another
 * commit, is not touched. A failure is recorded as `failed`, at the stage it happened in, like a run's.
 */
export async function mergeTask(
  deps: RunTaskDeps,
  taskId: number,
  sha: string,
): Promise<MergeResult> {
  const [row] = await deps.db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new Error(`task ${taskId} does not exist`)
  const allowed = outcome(row, 'merge_due')
  if (allowed.kind !== 'action') return { status: 'skipped', reason: allowed.reason }
  const detail = await mergeDetailOf(deps.db, taskId)
  if (detail?.sha !== sha) {
    return {
      status: 'skipped',
      reason: `the merge task ${taskId} waits for is of ${detail?.sha ?? 'no commit'}, not ${sha}`,
    }
  }
  const state: MergeState = { current: 'merge' }
  try {
    return await openAndIntegrate(deps, row, detail, state)
  } catch (error) {
    const message = errorMessage(error)
    const mergedSha = await mergedBeforeError(deps.db, taskId, row.mergedSha)
    if (mergedSha) {
      const pullRequestUrl = state.pullRequestUrl ?? ''
      return mergedDespite(deps.db, taskId, detail, { mergedSha, pullRequestUrl }, message)
    }
    const recorded = await enterStageFrom(deps.db, taskId, MERGING, 'failed', {
      failedAt: state.current,
      error: message,
    })
    if (!recorded) return leftWhileMerging(taskId, state.current)
    return { status: 'failed', stage: state.current, error: message }
  }
}

/**
 * The merge this job made before it failed, read again from the task: the work is in the integration branch,
 * so it is not failed and run again (#797). A task already done (the error came after its delivery) has none.
 */
async function mergedBeforeError(
  db: RunTaskDeps['db'],
  taskId: number,
  before: string | null,
): Promise<string | undefined> {
  const [now] = await db
    .select({ stage: task.stage, mergedSha: task.mergedSha })
    .from(task)
    .where(eq(task.id, taskId))
  if (!now?.mergedSha || now.mergedSha === before || now.stage === 'done') return undefined
  return now.mergedSha
}

/** Integrated work whose delivery failed after the merge is done, with the error that interrupted it. */
async function mergedDespite(
  db: RunTaskDeps['db'],
  taskId: number,
  detail: MergeDetail,
  integrated: { mergedSha: string; pullRequestUrl: string },
  error: string,
): Promise<MergeResult> {
  const { branch, sha } = detail
  const { mergedSha, pullRequestUrl } = integrated
  const recorded = await enterStageFrom(
    db,
    taskId,
    MERGING,
    'done',
    {
      branch,
      sha,
      pullRequestUrl,
      costUsd: detail.costUsd,
      attempts: detail.attempts,
      ...changeOf(detail),
      mergedSha,
      deliveryError: error,
    },
    { pullRequestUrl },
  )
  if (!recorded) return leftWhileMerging(taskId, 'pr')
  return { status: 'done', branch, sha, pullRequestUrl, summary: detail.agentSummary }
}

/** Opens the pull request of the approved commit, integrates it, and delivers it or leaves it waiting. */
async function openAndIntegrate(
  deps: RunTaskDeps,
  row: typeof task.$inferSelect,
  detail: MergeDetail,
  state: MergeState,
): Promise<MergeResult> {
  const { token } = await deps.github.installationToken(row.repository)
  const repo = await loadRepoConfig(deps.db, row.repository)
  const api: GithubApi = deps.githubApi ?? createGithubApi()
  const work: ApprovedWork = {
    db: deps.db,
    api,
    taskId: row.id,
    repository: row.repository,
    token,
    branch: detail.branch,
    integration: integrationBranch(repo),
    title: detail.title,
  }
  // The claim: a task cancelled since the `merge_due` check is not in `merge` any more, and is left as it is.
  const claimed = await enterStageFrom(deps.db, row.id, ['merge'], 'pr', {
    branch: detail.branch,
    sha: detail.sha,
  })
  if (!claimed) return leftWhileMerging(row.id, 'merge')
  state.current = 'pr'
  const pull = await api.openPullRequest(row.repository, token, {
    head: detail.branch,
    base: work.integration,
    title: detail.title,
    body: detail.pullRequestBody,
  })
  state.pullRequestUrl = pull.url
  if (detail.reviewRecord) {
    await recordReview(api, {
      ...work,
      number: pull.number,
      sha: detail.sha,
      body: detail.reviewRecord,
    })
  }
  // Opening the pull request took a call to GitHub; a cancel that came in meanwhile keeps it from being merged,
  // and the pull request it just opened is closed, so none is left open that no task owns.
  if ((await stageNow(deps.db, row.id)) !== 'pr') return abandoned(work, pull.number)
  const integrated = await integrate(work, detail.sha, pull)
  if (integrated.awaitingChecks || integrated.heldUntil) {
    const waiting = await awaitChecks(work, detail, pull.url, integrated)
    // A task cancelled while auto-merge was turned on would be merged by GitHub with nobody to integrate it.
    return waiting.status === 'skipped' ? abandoned(work, pull.number) : waiting
  }
  return delivered(deps, { work, row, detail, pullRequestUrl: pull.url, integrated }, repo)
}

/**
 * Posts the factory's review on the pull request it just opened, on the reviewed commit, so GitHub shows it among
 * the pull request's reviews (#1180). It is a comment review: GitHub refuses an approval from the pull request's
 * own author, and the factory's App opened it. A failure is logged and does not stop the delivery, since the
 * description already holds the same review and the checks are what gates the merge.
 */
async function recordReview(
  api: Pick<GithubApi, 'postPullRequestReview'>,
  input: {
    repository: string
    token: string
    taskId: number
    number: number
    sha: string
    body: string
  },
): Promise<void> {
  await api
    .postPullRequestReview(input.repository, input.token, input.number, {
      sha: input.sha,
      body: input.body,
    })
    .catch((error: unknown) => {
      console.log(
        JSON.stringify({
          event: 'review_not_recorded',
          taskId: input.taskId,
          number: input.number,
          error: errorMessage(error),
        }),
      )
    })
}

/**
 * The task left `pr` (it was cancelled) while its pull request was open and not merged: the pull request is
 * closed, which turns off a pending auto-merge too. A close that fails is logged; the task is not this job's.
 * When GitHub merged it first (auto-merge), the close fails and the merge commit is recorded on the task, so a
 * relabel does not start over work that is in the integration branch (#1044).
 */
async function abandoned(work: ApprovedWork, number: number): Promise<MergeResult> {
  await work.api
    .closePullRequest(work.repository, work.token, number)
    .catch(async (error: unknown) => {
      console.log(
        JSON.stringify({
          event: 'abandoned_pull_request_not_closed',
          taskId: work.taskId,
          number,
          error: errorMessage(error),
        }),
      )
      await recordMergedAnyway(work, number)
    })
  return leftWhileMerging(work.taskId, 'pr')
}

/** The merge commit of a pull request GitHub merged before the factory could close it, kept on the task. */
async function recordMergedAnyway(work: ApprovedWork, number: number): Promise<void> {
  const pull = await work.api
    .readPullRequest(work.repository, work.token, number)
    .catch(() => undefined)
  if (!pull?.merged || !pull.mergeCommitSha) return
  await work.db
    .update(task)
    .set({ mergedSha: pull.mergeCommitSha })
    .where(and(eq(task.id, work.taskId), isNull(task.mergedSha)))
  console.log(
    JSON.stringify({
      event: 'abandoned_pull_request_merged',
      taskId: work.taskId,
      number,
      mergedSha: pull.mergeCommitSha,
    }),
  )
}

/**
 * The work is approved and its pull request waits for the repository's required checks. The merge ends here:
 * the pre-release and the release follow the merge, from the `integrate-after-ci` cron, which reads what it
 * needs for them from this stage's detail.
 */
async function awaitChecks(
  work: ApprovedWork,
  detail: MergeDetail,
  pullRequestUrl: string,
  integrated: Integrated,
): Promise<MergeResult> {
  const { branch, sha } = detail
  const recorded = await enterStageFrom(
    work.db,
    work.taskId,
    ['pr'],
    'done',
    {
      branch,
      sha,
      pullRequestUrl,
      costUsd: detail.costUsd,
      attempts: detail.attempts,
      agentSummary: detail.agentSummary,
      ...changeOf(detail),
      ...describeIntegration(integrated),
    },
    {
      pullRequestUrl,
      awaitingCiSha: sha,
      integrationHeld: integrated.heldUntil !== undefined,
    },
  )
  if (!recorded) return leftWhileMerging(work.taskId, 'pr')
  return { status: 'done', branch, sha, pullRequestUrl, summary: detail.agentSummary }
}

/** The integrated work gets its pre-release, the task is done, and the release mode says what follows. */
async function delivered(
  deps: RunTaskDeps,
  input: {
    work: ApprovedWork
    row: typeof task.$inferSelect
    detail: MergeDetail
    pullRequestUrl: string
    integrated: Integrated
  },
  repo: Awaited<ReturnType<typeof loadRepoConfig>>,
): Promise<MergeResult> {
  const { work, row, detail, pullRequestUrl, integrated } = input
  const { branch, sha } = detail
  // A task cancelled while it was merged keeps its `mergedSha` but gets no pre-release (#1044).
  if ((await stageNow(work.db, row.id)) !== 'pr') return leftWhileMerging(row.id, 'pr')
  const handed = await deliverPreRelease(
    { db: work.db, api: work.api },
    {
      taskId: row.id,
      repository: row.repository,
      token: work.token,
      issueNumber: row.issueNumber,
      item: itemRef(row),
      title: detail.issueTitle,
      sha,
      pullRequestUrl,
      attempts: detail.attempts,
      costUsd: detail.costUsd,
      agentSummary: detail.agentSummary,
      risk: detail.risk,
    },
    integrated,
  )
  const recorded = await enterStageFrom(
    work.db,
    row.id,
    ['pr'],
    'done',
    {
      branch,
      sha,
      pullRequestUrl,
      costUsd: detail.costUsd,
      attempts: detail.attempts,
      ...changeOf(detail),
      ...describeIntegration(integrated),
      ...describeDelivery(handed),
    },
    { pullRequestUrl },
  )
  // A task cancelled while it was integrated stays cancelled, and nothing releases it.
  if (!recorded) return leftWhileMerging(row.id, 'pr')
  const preRelease = 'tag' in handed ? handed.tag : undefined
  // A release follows only a delivery that was made.
  const released = preRelease
    ? await releaseByMode(
        { db: work.db, github: deps.github, api: work.api },
        {
          taskId: row.id,
          sha,
          mode: repo.releaseMode ?? deps.releaseMode,
          actor: `agent:${detail.reviewer}`,
        },
      )
    : undefined
  return {
    status: 'done',
    branch,
    sha,
    pullRequestUrl,
    summary: detail.agentSummary,
    preRelease,
    released,
  }
}
