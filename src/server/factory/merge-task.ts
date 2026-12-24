import {
  evaluationMode,
  evaluationPullUrl,
  holdEvaluation,
  UnknownEvaluationPull,
} from './approval-handoff'
import { itemRef } from './item-ref'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

import type { Evaluation } from '../evals/evaluation'
import type { Comparison } from '../evals/compare'
import { getPool } from '../db'
import * as schema from '../db/schema'
import { stageEvent, task } from '../db/schema'
import { createGithubApi, type GithubApi } from '../github/pulls'

import type { RiskAssessment } from '../../shared/panel'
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
import { enterStageFrom, refuseUnlessRunMayRecord, TaskCancelled, type TaskPatch } from './stages'
import { outcome } from './transitions'

/**
 * What a run leaves in the `merge` stage once the review approved its work: everything the `merge-task` job
 * needs to open the pull request, integrate it and deliver it, so the job needs no sandbox.
 */
export type MergeDetail = {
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
  evaluationReport?: string
  evaluationEvidence?:
    Pick<Evaluation, 'cases' | 'costNotes'> | (Comparison & Pick<Evaluation, 'cases'>)
  evaluated?: PendingEvaluation
  /** Already published before a hold deferred this evaluated approval. */
  publishedPull?: number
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

type MergeDeps = Pick<RunTaskDeps, 'db' | 'github' | 'githubApi' | 'releaseMode' | 'evaluationMode'>

/** What the job did: the run's own result once it got that far, or why the task was not its to merge. */
export type MergeResult = RunResult | { status: 'skipped'; reason: string }

export type PendingEvaluation = {
  integration: string
  paths: string[]
  mode: 'auto' | 'trial'
  base: string
}
type EvaluatedApproval = {
  eventId: number
  record: () => void
  owner: { id: string; lease_token: string }
  signal?: AbortSignal
}
export async function enterMerge(
  taskId: number,
  detail: MergeDetail,
  approval?: EvaluatedApproval,
): Promise<void> {
  return queueApproval(taskId, detail, undefined, approval)
}

/** Write the waiting stage and its job together. A new approval of the same
 * commit gets a new event so an old delivery cannot take its place. */
export async function queueApproval(
  taskId: number,
  detail: MergeDetail,
  evaluation?: PendingEvaluation & { pullRequestUrl?: string },
  approval?:
    | EvaluatedApproval
    | {
        mergeEventId: number
        stage: MergeState['current']
        heldUntil?: Date
        refused?: Omit<Evaluation, 'record'>
        pullRequestUrl?: string
      },
) {
  const stage = evaluation ? 'review' : 'merge'
  const deferred = approval && 'mergeEventId' in approval ? approval : undefined
  const pullRequestUrl = deferred?.pullRequestUrl ?? evaluation?.pullRequestUrl
  const client = await getPool().connect()
  try {
    await drizzle(client, { schema }).transaction(async (tx) => {
      // Approved work of a task cancelled during its review neither waits in merge nor gets a job.
      await refuseUnlessRunMayRecord(tx as never, taskId)
      if (approval && 'mergeEventId' in approval) {
        await requireApproval(tx, taskId, detail.sha, approval.mergeEventId, approval.stage)
      } else if (approval) {
        const [row] = await tx.select().from(task).where(eq(task.id, taskId))
        const [last] = await tx
          .select()
          .from(stageEvent)
          .where(eq(stageEvent.taskId, taskId))
          .orderBy(desc(stageEvent.id))
          .limit(1)
        if (
          outcome(row, 'evaluation_due').kind !== 'action' ||
          row.headSha !== detail.sha ||
          last?.id !== approval.eventId ||
          (last.detail as { refused?: unknown })?.refused
        )
          return
        approval.signal?.throwIfAborted()
      }
      const [event] = await tx
        .insert(stageEvent)
        .values({
          taskId,
          stage,
          detail: evaluation ? { evaluation, work: detail, refused: deferred?.refused } : detail,
        })
        .returning({ id: stageEvent.id })
      await tx
        .update(task)
        .set({
          stage,
          ...(evaluation ? { headSha: detail.sha } : {}),
          ...(pullRequestUrl ? { pullRequestUrl } : {}),
        })
        .where(eq(task.id, taskId))
      await jobBackend().enqueueInTransaction(
        client,
        evaluation
          ? {
              name: 'evaluate-change',
              input: { taskId, sha: detail.sha, eventId: event.id },
              concurrencyKey: 'factory-evaluation',
              idempotencyKey: 'evaluate-' + event.id,
              maxAttempts: 2,
            }
          : {
              name: 'merge-task',
              input: {
                taskId,
                sha: detail.sha,
                ...(detail.evaluated ? { eventId: event.id } : {}),
              },
              idempotencyKey: `merge-${event.id}`,
              ...(deferred?.heldUntil
                ? {
                    delaySeconds: Math.max(
                      1,
                      Math.ceil((deferred.heldUntil.getTime() - Date.now()) / 1000),
                    ),
                  }
                : AHEAD_OF_RUNS),
            },
      )
      // A receipt failure rolls back both the stage and its job.
      if (approval && 'owner' in approval) {
        // Hold the same delivery through commit. A replacement lease, even on
        // the same job and approval, cannot authorize this worker's receipt.
        const held = await client.query(
          `select id from loopzero_jobs where id=$1 and lease_token=$2
          and name='evaluate-change' and attempts=1 and locked_until>clock_timestamp()
          and completed_at is null and failed_at is null for update`,
          [approval.owner.id, approval.owner.lease_token],
        )
        if (!held.rowCount || approval.signal?.aborted) throw new Error('Evaluation lease lost')
        if (!evaluation) approval.record()
      }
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
  return (await mergeEventOf(db, taskId))?.detail
}

/** A delayed merge and its predecessor can name the same SHA. Only the job
 * queued with this approval may take it or fail it on redelivery. */
export async function mergeForDelivery(
  db: Pick<MergeDeps['db'], 'select'>,
  taskId: number,
  expectedEventId?: number,
) {
  const event = await mergeEventOf(db, taskId)
  if (expectedEventId !== undefined) return event?.id === expectedEventId ? event : undefined
  return event?.detail.evaluated || event?.detail.evaluationReport ? undefined : event
}

async function mergeEventOf(db: Pick<RunTaskDeps['db'], 'select'>, taskId: number) {
  const [event] = await db
    .select({ id: stageEvent.id, detail: stageEvent.detail })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'merge')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  return event?.detail ? { id: event.id, detail: event.detail as MergeDetail } : undefined
}

class ReplacedApproval extends Error {}
class MovedBase extends Error {
  constructor(readonly head: string) {
    super('The integration head moved')
  }
}

async function requireApproval(
  db: Pick<MergeDeps['db'], 'select'>,
  taskId: number,
  sha: string,
  eventId: number,
  stage: MergeState['current'],
) {
  const [row] = await db.select().from(task).where(eq(task.id, taskId))
  if (
    row?.stage !== stage ||
    row.headSha !== sha ||
    (await mergeEventOf(db, taskId))?.id !== eventId
  )
    throw new ReplacedApproval()
}

class StaleEvaluation extends Error {
  constructor(reason = 'The evaluated work or integration branch changed') {
    super(reason)
  }
}

/** Where a merge is, so a failure is recorded at the stage it happened in. */
type MergeState = {
  current: 'merge' | 'pr'
  pullRequestUrl?: string
  restoreHold?: () => Promise<void>
  integrating?: boolean
}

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
  deps: MergeDeps,
  taskId: number,
  sha: string,
  expectedEventId?: number,
  signal?: AbortSignal,
): Promise<MergeResult> {
  const [row] = await deps.db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new Error(`task ${taskId} does not exist`)
  const allowed = outcome(row, 'merge_due')
  if (allowed.kind !== 'action') return { status: 'skipped', reason: allowed.reason }
  const event = await mergeForDelivery(deps.db, taskId, expectedEventId)
  const detail = event?.detail
  if (!event || detail?.sha !== sha) {
    return {
      status: 'skipped',
      reason: `the merge task ${taskId} waits for is of ${detail?.sha ?? 'no commit'}, not ${sha}`,
    }
  }
  const state: MergeState = { current: 'merge' }
  try {
    return await openAndIntegrate(deps, row, detail, state, event.id, signal)
  } catch (error) {
    let failure = error
    let retryHold = false
    const recordFailure = async (
      stage: 'handoff' | 'failed',
      facts: Record<string, unknown>,
      patch: TaskPatch = {},
    ) => {
      if (!detail.evaluated && !detail.evaluationReport)
        return enterStageFrom(deps.db, taskId, MERGING, stage, facts, patch)
      return deps.db.transaction(async (tx) => {
        const [current] = await tx.select().from(task).where(eq(task.id, taskId)).for('update')
        if (
          current?.stage !== state.current ||
          current.headSha !== sha ||
          (await mergeEventOf(tx, taskId))?.id !== event.id
        )
          return false
        return enterStageFrom(tx, taskId, [state.current], stage, facts, patch)
      })
    }
    if (error instanceof ReplacedApproval || error instanceof TaskCancelled)
      return leftWhileMerging(taskId, state.current)
    if (
      error instanceof MovedBase ||
      error instanceof StaleEvaluation ||
      (state.restoreHold && !state.integrating)
    ) {
      try {
        await state.restoreHold?.()
      } catch (holdError) {
        if (holdError instanceof ReplacedApproval) return leftWhileMerging(taskId, state.current)
        retryHold = holdError instanceof UnknownEvaluationPull || error instanceof StaleEvaluation
        failure = new Error(
          'Could not restore the evaluation draft hold: ' + errorMessage(holdError),
        )
      }
    }
    const pullRequestUrl = state.pullRequestUrl ?? row.pullRequestUrl
    if ((failure instanceof MovedBase || retryHold) && detail.evaluated) {
      const { evaluated, ...approved } = detail
      delete approved.evaluationReport
      delete approved.evaluationEvidence
      delete approved.publishedPull
      try {
        await queueApproval(
          taskId,
          approved,
          failure instanceof MovedBase ? { ...evaluated, base: failure.head } : evaluated,
          {
            // Once authorization was refused, recovery can only publish the
            // handover, even if the owner switches back to auto.
            refused: retryHold
              ? {
                  reasons: [
                    error instanceof StaleEvaluation || error instanceof MovedBase
                      ? error.message
                      : 'Could not publish the evaluated pull request',
                    'Could not confirm the evaluation draft hold',
                  ],
                  costNotes: detail.evaluationEvidence?.costNotes ?? [],
                  cases: detail.evaluationEvidence?.cases,
                  comparison:
                    detail.evaluationEvidence && 'ok' in detail.evaluationEvidence
                      ? detail.evaluationEvidence
                      : undefined,
                }
              : undefined,
            mergeEventId: event.id,
            stage: state.current,
            pullRequestUrl: pullRequestUrl ?? undefined,
          },
        )
        return { status: 'evaluating', branch: detail.branch, sha, summary: detail.agentSummary }
      } catch (retryError) {
        if (retryError instanceof ReplacedApproval || retryError instanceof TaskCancelled)
          return leftWhileMerging(taskId, state.current)
        if (retryHold) throw retryError
        failure = new StaleEvaluation(
          'The integration head moved and the evaluation could not be queued again',
        )
      }
    }
    const message = errorMessage(failure)
    if (failure instanceof StaleEvaluation) {
      const reason = [message, detail.evaluationReport].filter(Boolean).join('\n\n')
      const recorded = await recordFailure(
        'handoff',
        {
          branch: detail.branch,
          sha,
          reason,
          cause: 'agent_configuration',
          comparison: { ...detail.evaluationEvidence, ok: false, reasons: [message] },
          pullRequestUrl,
        },
        pullRequestUrl ? { pullRequestUrl } : {},
      )
      if (!recorded) return leftWhileMerging(taskId, state.current)
      return { status: 'handoff', branch: detail.branch, sha, reason, pullRequestUrl }
    }
    const mergedSha = await mergedBeforeError(deps.db, taskId, row.mergedSha)
    if (mergedSha) {
      const pullRequestUrl = state.pullRequestUrl ?? ''
      return mergedDespite(deps.db, taskId, detail, { mergedSha, pullRequestUrl }, message)
    }
    const recorded = await recordFailure(
      'failed',
      {
        failedAt: state.current,
        error: message,
      },
      detail.evaluated && pullRequestUrl ? { pullRequestUrl } : {},
    )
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

// Guard only the two writes authorizing this pull. The ordinary integration
// path also handles clean PRs, draft retries and promotion of the merged work.
async function integrateEvaluated(
  work: ApprovedWork,
  sha: string,
  pull: Parameters<typeof integrate>[2],
  validate: () => Promise<void>,
) {
  const api: GithubApi = Object.create(work.api)
  let refused: { error: unknown } | undefined
  api.enableAutoMerge = async (...args) => {
    if (args[2] === pull.number) await validate()
    return work.api.enableAutoMerge(...args)
  }
  api.mergePullRequest = async (...args) => {
    if (args[2] === pull.number) {
      try {
        await validate()
      } catch (error) {
        // integrate returns GitHub merge refusals as ordinary results. Preserve
        // the host's own failure so the job can requeue or hand over instead.
        refused = { error }
        throw error
      }
    }
    return work.api.mergePullRequest(...args)
  }
  const result = await integrate({ ...work, api }, sha, pull)
  if (refused) throw refused.error
  return result
}

/** Opens the pull request of the approved commit, integrates it, and delivers it or leaves it waiting. */
async function openAndIntegrate(
  deps: MergeDeps,
  row: typeof task.$inferSelect,
  detail: MergeDetail,
  state: MergeState,
  eventId: number,
  signal?: AbortSignal,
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
  const { evaluated, evaluationReport } = detail
  let validateApproval: (() => Promise<void>) | undefined
  if (evaluated || evaluationReport) {
    state.restoreHold = async () => {
      const url =
        state.pullRequestUrl ??
        (await evaluationPullUrl(
          api,
          row.repository,
          token,
          work.branch,
          work.integration,
          row.pullRequestUrl,
        ))
      if (!url) return
      state.pullRequestUrl = url
      await requireApproval(deps.db, row.id, detail.sha, eventId, state.current)
      await holdEvaluation(api, row.repository, token, url, work.integration)
    }
    validateApproval = async () => {
      const db = deps.db
      let branch: string | undefined
      let head: string | undefined
      let current: string
      try {
        branch = await api.branchHead(row.repository, token, work.branch)
        head = await api.branchHead(row.repository, token, work.integration)
        current = integrationBranch(await loadRepoConfig(db, row.repository))
      } catch {
        throw new StaleEvaluation('Could not confirm the evaluated work and integration heads')
      }
      await requireApproval(db, row.id, detail.sha, eventId, state.current)
      // An expired token can still be acknowledged. Settle this approval before
      // returning, unless the event or task changed while the worker was away.
      if (signal?.aborted) throw new StaleEvaluation('The evaluated merge lost its job lease')
      if (
        evaluated?.mode !== 'auto' ||
        (deps.evaluationMode ?? evaluationMode(process.env)) !== 'auto'
      )
        throw new StaleEvaluation('Automatic integration requires evaluation mode auto')
      if (
        !evaluationReport ||
        !head ||
        branch !== detail.sha ||
        evaluated.integration !== work.integration ||
        current !== work.integration
      )
        throw new StaleEvaluation()
      if (head !== evaluated.base) throw new MovedBase(head)
    }
    await validateApproval()
  }
  const pr = { branch: detail.branch, sha: detail.sha }
  const claimed = validateApproval
    ? await deps.db.transaction(async (tx) => {
        // The conditional stage update holds the task until the event check commits.
        if (!(await enterStageFrom(tx, row.id, ['merge'], 'pr', pr))) return false
        await requireApproval(tx, row.id, detail.sha, eventId, 'pr')
        return true
      })
    : await enterStageFrom(deps.db, row.id, ['merge'], 'pr', pr)
  if (!claimed) return leftWhileMerging(row.id, 'merge')
  state.current = 'pr'
  const pull = await api.openPullRequest(row.repository, token, {
    head: detail.branch,
    base: work.integration,
    title: detail.title,
    body: evaluationReport
      ? detail.pullRequestBody + '\n\n' + evaluationReport
      : detail.pullRequestBody,
  })
  state.pullRequestUrl = pull.url
  if (detail.publishedPull !== pull.number && detail.evaluationReport && pull.draft !== undefined)
    await api.commentOnIssue(row.repository, token, pull.number, detail.evaluationReport)
  if (detail.publishedPull !== pull.number && detail.reviewRecord) {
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
  await validateApproval?.()
  state.integrating = true
  const integrated = validateApproval
    ? await integrateEvaluated(work, detail.sha, pull, validateApproval)
    : await integrate(work, detail.sha, pull)
  if (validateApproval && integrated.heldUntil) {
    // No authorization yet. The CI cron must never take over this decision.
    await state.restoreHold?.()
    await validateApproval()
    await queueApproval(row.id, { ...detail, publishedPull: pull.number }, undefined, {
      mergeEventId: eventId,
      stage: 'pr',
      heldUntil: integrated.heldUntil,
      pullRequestUrl: pull.url,
    })
    return {
      status: 'merging',
      branch: detail.branch,
      sha: detail.sha,
      summary: detail.agentSummary,
    }
  }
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
  deps: MergeDeps,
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
