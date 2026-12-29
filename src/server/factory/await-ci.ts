import { and, desc, eq, gt, isNotNull, notExists, notLike, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import { LENS_PREFIX } from './lens-review'
import type { Database } from '../db'
import { review, stageEvent, task } from '../db/schema'
import type { GithubApp } from '../github/app'
import { passReads } from '../github/pass-reads'
import {
  autoMergeOrMergeable,
  type CheckReport,
  type GithubApi,
  type PullRequestMerger,
} from '../github/pulls'
import { automaticRunsSincePerson } from '../panel/queries'

import { errorMessage } from './error-message'
import { integrationBranch } from './branches'
import { attachEvidence, type EvidenceApi } from './check-evidence'
import {
  checksFeedback,
  decideWaitingIntegration,
  evidenceOfNote,
  fixedBaseNote,
  pushesToBranch,
  type WaitingIntegration,
  type WaitingStep,
} from './ci-wait'
import { createPreRelease, type ReleaseMode } from './deliver'
import { readRisk } from './risk'
import {
  advancePreRelease,
  type Advanced,
  describeDelivery,
  describeIntegration,
  releaseByMode,
  taskMerge,
  type Handed,
} from './integration'
import { fixGoesFirst, lineHolds } from '../line/incident'

import { conflictTurnHolds } from './conflict-turn'
import { heldRepositories } from './promotion-merge'
import { loadRepoConfig } from './repo-config'
import { outcome } from './transitions'
import { raiseFinding, type Found } from './findings'
import { appBotUserId } from './issue-trust'
import { itemRef } from './item-ref'
import { itemIdentifier, squashTitle } from './run-support'
import { mergeQueueHold, mergeQueueRefusal } from './merge-queue'
import { selfCiRefusal } from './self-ci'

export type AwaitCiDeps = {
  db: Database
  github: GithubApp
  api: GithubApi
  /** Reads the log or annotations of a failed check, so the note carries what the sandbox cannot open. */
  checks: EvidenceApi
  /** The factory's release mode, for a repository that sets none. */
  releaseMode: ReleaseMode | undefined
  now?: () => Date
  /** Runs the task again on its branch with the note as feedback (the panel's `sendBackAutomatically`). */
  sendBack: (taskId: number, note: string) => Promise<void>
  /**
   * Runs the task again to merge the integration branch, which passes again the checks it had failed, into
   * its branch, with no agent; `note` is the record of why (the panel's `mergeFixedBase`).
   */
  mergeBase: (taskId: number, note: string) => Promise<void>
  /**
   * Runs the task again on its branch to merge the integration branch `base`, or from the base when the
   * branch is gone (`sendBackConflictAutomatically`).
   */
  sendBackConflict: (taskId: number, base: string) => Promise<void>
}

/** What an integration needs once the merge exists. */
type IntegrationDeps = Pick<AwaitCiDeps, 'db' | 'github' | 'api' | 'releaseMode' | 'now'> & {
  /** The GitHub user id of the factory's App (`appBotUserId`); read from the environment when not given. */
  botUserId?: number
}

export type AwaitCiResult = {
  merged: number[]
  sentBack: number[]
  /** Tasks whose branch was deleted and pull request closed, run again from the integration branch. */
  startedOver: number[]
  /** Tasks whose pull request conflicts with its base, run again on their branch to merge it. */
  conflictSentBack: number[]
  toPerson: number[]
  waiting: number
  /** Tasks that wait because the required checks they failed fail on the head of the integration branch too. */
  waitingOnBase: number[]
  /** Tasks run again to merge the integration branch, which passes now the checks it had failed, into their branch. */
  baseFixed: number[]
  /** Tasks whose integration a pass claimed and did not complete (an error, a restart), completed on this one. */
  resumed: number[]
  /** What stopped a task on this pass; it is looked at again on the next one. */
  errors: string[]
  /** Failed checks whose evidence GitHub would not give: the work went back with their links only. */
  unreadEvidence: string[]
  /**
   * Tasks left waiting, with the reason, because their pull request is in the merge queue: the run their step
   * would queue pushes to its branch, which takes it out of the queue (#1625).
   */
  inMergeQueue: { taskId: number; reason: string }[]
}

type Waiting = {
  row: typeof task.$inferSelect
  verifiedSha: string
  number: number
  token: string
  /** The detail of the `done` stage the run ended with: what the pre-release needs. */
  done: Record<string, unknown>
  /**
   * The repository keeps the merge (`delivery: 'pull_request'` on the `done` event, #1550): the factory turned no
   * auto-merge on, so it turns none off, and it never merges, promotes or tags.
   */
  pullRequestOnly?: boolean
}

const pullNumber = (url: string | null): number => {
  const found = /\/pull\/(\d+)$/.exec(url ?? '')
  if (!found) throw new Error(`the task has no pull request to wait on: ${url ?? 'none'}`)
  return Number(found[1])
}

/**
 * GitHub merged the verified commit: the integration finishes as a direct merge does, from the same code.
 * The task is claimed by clearing its wait, in the same transaction as the `done` event that records the merge
 * as pending, so a second pass that sees the same merge does nothing and one that follows a failure completes it.
 */
async function finish(deps: AwaitCiDeps, w: Waiting, mergedSha: string): Promise<boolean> {
  const pending = await claimIntegration(deps.db, w, mergedSha, 'auto-merge')
  if (!pending) return false
  await completeIntegration(deps, pending)
  return true
}

/** What made the merge: GitHub's auto-merge of the verified commit, or a person merging a handoff's pull request. */
type IntegratedBy = 'auto-merge' | 'person'

/**
 * What a claimed integration still has to do, kept on its `done` event (`detail.pendingCompletion`) until the
 * pre-release is recorded: what the pre-release needs from the run, and where the pre-release branch went once
 * it advanced, so a retry makes the pre-release on the same commit (the same tag) instead of advancing again.
 */
export type PendingCompletion = {
  integratedBy: IntegratedBy
  attempts: number
  agentSummary: string
  advanced?: Advanced
}

/** The completion a `done` event's detail says is still pending, or none. */
export function pendingCompletionOf(detail: unknown): PendingCompletion | null {
  const record = (detail ?? {}) as Record<string, unknown>
  const pending = record.pendingCompletion as Partial<PendingCompletion> | null | undefined
  if (!pending || typeof pending !== 'object') return null
  const integratedBy: IntegratedBy = record.integratedBy === 'person' ? 'person' : 'auto-merge'
  return {
    integratedBy,
    attempts: Number(pending.attempts ?? 1) || 1,
    agentSummary: String(pending.agentSummary ?? ''),
    ...(pending.advanced && typeof pending.advanced === 'object'
      ? { advanced: pending.advanced }
      : {}),
  }
}

/** A claimed integration: its task, the pending `done` event and what is left to do. */
type Claimed = {
  row: typeof task.$inferSelect
  verifiedSha: string
  mergedSha: string
  token: string
  eventId: number
  detail: Record<string, unknown>
  pending: PendingCompletion
}

/**
 * Claims the task (its wait cleared for GitHub's auto-merge, its handoff ended for a person's merge) and records
 * the merge on a pending `done` event in one transaction: either both happen or neither does, so no claimed task
 * is left without the event a later pass completes.
 */
async function claimIntegration(
  db: Database,
  w: Waiting,
  mergedSha: string,
  integratedBy: IntegratedBy,
  /** Who merged it and who accepted the merge, kept on the `done` event. */
  merge: { mergedBy?: PullRequestMerger; acceptedBy?: 'owner' } = {},
): Promise<Claimed | null> {
  const { row, verifiedSha, token } = w
  const risk = readRisk(w.done.risk)
  const pending: PendingCompletion = {
    integratedBy,
    attempts: Number(w.done.attempts ?? 1),
    agentSummary: String(w.done.agentSummary ?? ''),
  }
  const detail: Record<string, unknown> = {
    sha: verifiedSha,
    pullRequestUrl: row.pullRequestUrl,
    integratedBy,
    ...(risk ? { risk } : {}),
    mergedSha,
    ...(merge.mergedBy ? { mergedBy: merge.mergedBy } : {}),
    ...(merge.acceptedBy ? { acceptedBy: merge.acceptedBy } : {}),
    pendingCompletion: pending,
  }
  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(task)
      .set(
        integratedBy === 'person'
          ? { stage: 'done', mergedSha }
          : { mergedSha, awaitingCiSha: null, integrationHeld: false },
      )
      .where(
        integratedBy === 'person'
          ? and(eq(task.id, row.id), eq(task.stage, 'handoff'))
          : and(eq(task.id, row.id), eq(task.awaitingCiSha, verifiedSha)),
      )
      .returning({ id: task.id })
    if (claimed.length === 0) return null
    const [event] = await tx
      .insert(stageEvent)
      .values({ taskId: row.id, stage: 'done', detail })
      .returning({ id: stageEvent.id })
    return { row, verifiedSha, mergedSha, token, eventId: event.id, detail, pending }
  })
}

/**
 * What follows a merge into the integration branch, once the task is claimed: the branch goes, the pre-release
 * branch advances and the pre-release is made. Each step is recorded on the pending `done` event as it is done,
 * so a pass that resumes a failed completion repeats only what is left. Only the factory's own merge starts a
 * release by mode; work a person merged waits for the release train, or for a person, like any other
 * integrated work.
 */
async function completeIntegration(deps: IntegrationDeps, c: Claimed): Promise<void> {
  const { row, verifiedSha, mergedSha, token, pending } = c
  let detail = c.detail
  const record = async (next: Record<string, unknown>) => {
    await deps.db.update(stageEvent).set({ detail: next }).where(eq(stageEvent.id, c.eventId))
    detail = next
  }
  await deps.api.deleteBranch(row.repository, token, `factory/${row.issueNumber}`).catch(() => {})
  const repo = await loadRepoConfig(deps.db, row.repository)
  let advanced = pending.advanced
  if (!advanced) {
    advanced = await advancePreRelease(deps, {
      repository: row.repository,
      token,
      integration: integrationBranch(repo),
      mergedSha,
    })
    await record({
      ...detail,
      ...describeIntegration({ mergedSha, ...advanced }),
      pendingCompletion: { ...pending, advanced },
    })
  }
  let handed: Handed
  try {
    handed = await createPreRelease(
      { db: deps.db, api: deps.api },
      {
        taskId: row.id,
        repository: row.repository,
        token,
        issueNumber: row.issueNumber,
        item: itemRef(row),
        title: row.issueTitle,
        sha: verifiedSha,
        tagSha: advanced.developSha ?? mergedSha,
        pullRequestUrl: row.pullRequestUrl ?? undefined,
        attempts: pending.attempts,
        costUsd: row.costUsd,
        agentSummary: pending.agentSummary,
        risk: readRisk(detail.risk),
      },
    )
  } catch (error) {
    handed = { error: errorMessage(error) }
  }
  const completed = { ...detail }
  delete completed.pendingCompletion
  await record({ ...completed, ...describeDelivery(handed) })
  // A release follows only a delivery that was made, as after a direct merge. One lost to a crash here is left
  // to the release train, which releases integrated work: repeating it could release twice.
  if ('tag' in handed && pending.integratedBy === 'auto-merge') {
    const [reviewed] = await deps.db
      .select({ reviewer: review.reviewer })
      .from(review)
      .where(and(eq(review.taskId, row.id), notLike(review.reviewer, `${LENS_PREFIX}%`)))
      .orderBy(desc(review.id))
      .limit(1)
    await releaseByMode(
      { db: deps.db, github: deps.github, api: deps.api },
      {
        taskId: row.id,
        sha: verifiedSha,
        mode: repo.releaseMode ?? deps.releaseMode,
        actor: `agent:${reviewed?.reviewer ?? 'reviewer'}`,
      },
    )
  }
}

/**
 * Completes the integrations a pass claimed and did not finish (an error, a restart): every `done` task whose
 * last `done` event is still pending. Each is completed from the step it stopped at.
 */
async function resumeCompletions(deps: IntegrationDeps, result: AwaitCiResult): Promise<void> {
  const later = alias(stageEvent, 'later')
  const rows = await deps.db
    .select({ row: task, eventId: stageEvent.id, detail: stageEvent.detail })
    .from(stageEvent)
    .innerJoin(task, eq(task.id, stageEvent.taskId))
    .where(
      and(
        eq(stageEvent.stage, 'done'),
        eq(task.stage, 'done'),
        isNotNull(task.mergedSha),
        sql`(${stageEvent.detail} -> 'pendingCompletion') is not null`,
        notExists(
          deps.db
            .select({ id: later.id })
            .from(later)
            .where(
              and(
                eq(later.taskId, stageEvent.taskId),
                eq(later.stage, 'done'),
                gt(later.id, stageEvent.id),
              ),
            ),
        ),
      ),
    )
    .orderBy(task.id)
  for (const { row, eventId, detail } of rows) {
    const pending = pendingCompletionOf(detail)
    if (!pending) continue
    const recorded = (detail ?? {}) as Record<string, unknown>
    try {
      const { token } = await deps.github.installationToken(row.repository)
      await completeIntegration(deps, {
        row,
        verifiedSha: String(recorded.sha ?? row.headSha ?? ''),
        mergedSha: row.mergedSha!,
        token,
        eventId,
        detail: recorded,
        pending,
      })
      result.resumed.push(row.id)
    } catch (error) {
      result.errors.push(`task ${row.id}: ${errorMessage(error)}`)
    }
  }
}

/** The work goes to a person: the pull request stays as it is, and the issue says why. */
async function toPerson(
  deps: AwaitCiDeps,
  w: Waiting,
  step: Extract<WaitingStep, { kind: 'person' }>,
): Promise<boolean> {
  const { row, verifiedSha, token } = w
  if (step.stopAutoMerge) await stopAutoMerge(deps, w)
  const moved = await deps.db.transaction(async (tx) => {
    const claimed = await tx
      .update(task)
      .set({ stage: 'handoff', awaitingCiSha: null, integrationHeld: false })
      .where(and(eq(task.id, row.id), eq(task.awaitingCiSha, verifiedSha)))
      .returning({ id: task.id })
    if (claimed.length === 0) return false
    await tx.insert(stageEvent).values({
      taskId: row.id,
      stage: 'handoff',
      detail: {
        reason: step.reason,
        ...(step.cause ? { cause: step.cause } : {}),
        sha: verifiedSha,
        pullRequestUrl: row.pullRequestUrl,
        costUsd: row.costUsd,
      },
    })
    return true
  })
  if (!moved) return false
  await deps.api.commentOnIssue(
    row.repository,
    token,
    row.issueNumber,
    `The factory could not integrate this: ${step.reason}.\n\nIts work is in ${row.pullRequestUrl}, which stays open for a person.`,
  )
  return true
}

/**
 * What a failed required check says: the note with what the log says and the step that exited. Reading the
 * evidence never fails the pass; a log that could not be read is reported and the note says so.
 */
async function readFailure(
  deps: AwaitCiDeps,
  w: Waiting,
  reports: CheckReport[],
  result: AwaitCiResult,
): Promise<string> {
  const { row, token, verifiedSha } = w
  const failed = await attachEvidence(deps.checks, row.repository, token, verifiedSha, reports)
  for (const check of failed) {
    if (check.evidence && 'unreadable' in check.evidence) {
      result.unreadEvidence.push(`task ${row.id}: ${check.name}: ${check.evidence.unreadable}`)
    }
  }
  return checksFeedback(verifiedSha, failed)
}

/**
 * The hold ended on an integration a promotion held out: it is integrated now, as the run would have done.
 * An integration branch that requires checks gets auto-merge pinned to the verified commit, and the task waits
 * for them like any other; otherwise, or when GitHub finds the pull request clean, it is merged pinned to the
 * same commit and finished. An integration branch that merges through a merge queue gets neither: the integration
 * is refused with the reason (`mergeQueueRefusal`).
 */
async function integrateHeld(
  deps: AwaitCiDeps,
  w: Waiting,
  at: { required: string[]; base: string },
): Promise<boolean> {
  const { row, verifiedSha, token, number } = w
  const { required } = at
  const refusal =
    selfCiRefusal(row.repository, required) ??
    (await mergeQueueRefusal(deps.api, row.repository, token, at.base))
  if (refusal) throw new Error(refusal)
  const pull = { repo: row.repository, token, number, sha: verifiedSha }
  if (required.length > 0 && (await autoMergeOrMergeable(deps.api, pull)) === 'waiting') {
    await deps.db
      .update(task)
      .set({ integrationHeld: false })
      .where(and(eq(task.id, row.id), eq(task.awaitingCiSha, verifiedSha)))
    return false
  }
  // A repository that keeps the merge is never squashed by the factory (#1611).
  const merged = await deps.api.mergePullRequest(
    row.repository,
    token,
    number,
    verifiedSha,
    taskMerge(
      w.pullRequestOnly ? 'pull_request' : undefined,
      squashTitle(row.issueTitle, row.issueNumber, itemIdentifier(row)),
    ),
  )
  return finish(deps, w, merged.sha)
}

/**
 * What the integration branch's head reports. A read that fails throws: the pass records it and looks at
 * the task again, rather than blaming the task for a failure it cannot tell from the base's.
 */
async function readBase(
  deps: AwaitCiDeps,
  repository: string,
  token: string,
  branch: string,
): Promise<CheckReport[]> {
  const head = await deps.api.branchHead(repository, token, branch)
  if (!head) {
    throw new Error(`the integration branch ${branch} has no head to compare the checks with`)
  }
  return deps.api.checkReports(repository, token, head)
}

/**
 * The hold a red integration branch puts on a task, stored on its `done` event (`detail.baseHold`): the required
 * checks that fail on the head of the integration branch too, for the verified commit, and since when. Unlike
 * `baseBlame`, which only grows, it is the hold now: it is cleared as soon as no check is red there.
 */
export type BaseHold = { sha: string; checks: string[]; since: string }

/** The hold stored in the detail of a `done` event for this commit, or none; another commit's counts for nothing. */
export function baseHoldOf(detail: unknown, sha: string | null): BaseHold | null {
  const hold = (detail as { baseHold?: Partial<BaseHold> } | null | undefined)?.baseHold
  if (!hold || hold.sha !== sha || !Array.isArray(hold.checks) || hold.checks.length === 0) {
    return null
  }
  if (typeof hold.since !== 'string' || Number.isNaN(Date.parse(hold.since))) return null
  return { sha: hold.sha, checks: hold.checks, since: hold.since }
}

/** The hold after a pass: the checks red now, keeping `since` while any check stays red; none when no check is. */
export function nextBaseHold(
  before: BaseHold | null,
  sha: string,
  red: string[] | undefined,
  now: Date,
): BaseHold | null {
  if (!red || red.length === 0) return null
  const checks = [...new Set(red)].sort()
  // A base that never went green is one red, whichever of its checks fail now: the clock goes on.
  const since = before ? before.since : now.toISOString()
  return { sha, checks, since }
}

/**
 * What a pass stores on the `done` event of the verified commit (`detail.baseBlame`): every required check
 * found red on the base while it failed on that commit.
 */
type BaseBlame = { sha: string; checks: string[] }

/** The checks blamed on the base for the verified commit; a blame stored for another commit counts for nothing. */
function blamedOnBase(detail: unknown, verifiedSha: string): string[] {
  const blame = (detail as { baseBlame?: Partial<BaseBlame> } | null | undefined)?.baseBlame
  return blame?.sha === verifiedSha && Array.isArray(blame.checks) ? blame.checks : []
}

/**
 * Adds the checks this pass found red on the base to the ones blamed before, so a later pass still knows
 * whose their failure is once the base passes them (the list only grows while the commit waits), and keeps
 * `baseHold` as what is red there now.
 */
async function settleBase(
  deps: AwaitCiDeps,
  done: { id: number; detail: unknown },
  verifiedSha: string,
  before: string[],
  step: WaitingStep,
): Promise<void> {
  const detail = { ...((done.detail ?? {}) as Record<string, unknown>) }
  const red = step.kind === 'wait' ? step.baseRed : undefined
  let changed = false
  if (red && !red.every((name) => before.includes(name))) {
    const baseBlame: BaseBlame = { sha: verifiedSha, checks: [...new Set([...before, ...red])] }
    detail.baseBlame = baseBlame
    changed = true
  }
  // The hold is the red there is now: cleared when no check is red on the base, so it never outlives the red.
  const held = baseHoldOf(detail, verifiedSha)
  const hold = nextBaseHold(held, verifiedSha, red, deps.now?.() ?? new Date())
  if (JSON.stringify(hold) !== JSON.stringify(held) || (!hold && 'baseHold' in detail)) {
    if (hold) detail.baseHold = hold
    else delete detail.baseHold
    changed = true
  }
  if (!changed) return
  await deps.db.update(stageEvent).set({ detail }).where(eq(stageEvent.id, done.id))
}

/** Whether a `done` event records work handed to a repository that keeps the merge (#1550). */
export function deliveredAsPullRequest(detail: unknown): boolean {
  return (detail as { delivery?: unknown } | null | undefined)?.delivery === 'pull_request'
}

/**
 * Turns off the auto-merge the factory turned on, before the work goes back or to a person. A repository that keeps
 * the merge had none turned on by the factory, and whatever its owner set is theirs, so nothing is called there.
 */
async function stopAutoMerge(deps: Pick<AwaitCiDeps, 'api'>, w: Waiting): Promise<void> {
  if (w.pullRequestOnly) return
  await deps.api.disableAutoMerge(w.row.repository, w.token, w.number)
}

/**
 * The work branch of an issue, to delete once a person merged its pull request (#1573), or nothing when that name is
 * one of the branches the repository keeps (its integration or release branch): the factory never deletes a base.
 */
export function workBranchToDelete(
  issueNumber: number,
  kept: (string | undefined)[],
): string | undefined {
  const branch = `factory/${issueNumber}`
  return kept.some((name) => name !== undefined && name.toLowerCase() === branch.toLowerCase())
    ? undefined
    : branch
}

/**
 * Someone else merged the pull request of a repository that keeps the merge (#1550): the task is integrated from that
 * merge, as `adoptMergedHandoffs` records a person's merge, and its issue is closed now, since no release of the
 * factory's will close it. Its work branch is deleted (#1573), never the integration or the release branch; a delete
 * that fails is recorded on the event. Nothing is merged, promoted or tagged, and the `done` event keeps no pending completion, so
 * `resumeCompletions` never makes a pre-release of it. The task is claimed by clearing its wait, so a second pass that
 * sees the same merge does nothing. An issue that will not close is recorded on the event, never thrown.
 */
async function adoptPullRequestMerge(
  deps: AwaitCiDeps,
  w: Waiting,
  mergedSha: string,
): Promise<boolean> {
  const { row, verifiedSha, token } = w
  const risk = readRisk(w.done.risk)
  const detail: Record<string, unknown> = {
    sha: verifiedSha,
    pullRequestUrl: row.pullRequestUrl,
    attempts: Number(w.done.attempts ?? 1),
    agentSummary: String(w.done.agentSummary ?? ''),
    ...(risk ? { risk } : {}),
    delivery: 'pull_request',
    integratedBy: 'pull_request',
    mergedSha,
  }
  const eventId = await deps.db.transaction(async (tx) => {
    const claimed = await tx
      .update(task)
      .set({ mergedSha, awaitingCiSha: null, integrationHeld: false })
      .where(and(eq(task.id, row.id), eq(task.awaitingCiSha, verifiedSha)))
      .returning({ id: task.id })
    if (claimed.length === 0) return undefined
    const [event] = await tx
      .insert(stageEvent)
      .values({ taskId: row.id, stage: 'done', detail })
      .returning({ id: stageEvent.id })
    return event.id
  })
  if (eventId === undefined) return false
  await closeKeptMerge(deps, {
    repository: row.repository,
    issueNumber: row.issueNumber,
    token,
    eventId,
    detail,
    comment: `${row.pullRequestUrl ?? 'The pull request'} was merged as ${mergedSha.slice(0, 7)}, so this is done. The repository keeps its own merge: the factory merged, promoted and tagged nothing.`,
  })
  return true
}

/**
 * Closes integrated work of a repository that keeps the merge, whose `done` event `eventId` is recorded: its work branch
 * is deleted (#1573), never the integration or the release branch, and its issue gets `comment` and is closed. What
 * failed is recorded on the event, never thrown.
 */
export async function closeKeptMerge(
  deps: Pick<AwaitCiDeps, 'db' | 'api'>,
  c: {
    repository: string
    issueNumber: number
    token: string
    eventId: number
    detail: Record<string, unknown>
    comment: string
  },
): Promise<void> {
  const closing: Record<string, unknown> = {}
  const repo = await loadRepoConfig(deps.db, c.repository)
  const branch = workBranchToDelete(c.issueNumber, [integrationBranch(repo), repo.releaseBranch])
  if (branch) {
    try {
      await deps.api.deleteBranch(c.repository, c.token, branch)
      closing.branchDeleted = branch
    } catch (error) {
      closing.branchError = errorMessage(error)
    }
  }
  try {
    await deps.api.commentOnIssue(c.repository, c.token, c.issueNumber, c.comment)
    await deps.api.closeIssue(c.repository, c.token, c.issueNumber)
    closing.issueClosed = true
  } catch (error) {
    closing.issueError = errorMessage(error)
  }
  await deps.db
    .update(stageEvent)
    .set({ detail: { ...c.detail, ...closing } })
    .where(eq(stageEvent.id, c.eventId))
}

/**
 * The detail of the `done` event of approved work the integration branch already held at `mergedSha` when the run
 * brought it in (#1804): nothing of the work's own was left to push. In a repository that keeps the merge it is
 * integrated as a merge of its pull request is (`adoptPullRequestMerge`); elsewhere as a person's merge is
 * (`adoptMergedHandoffs`), with the completion pending, so the next `integrate-after-ci` pass makes the pre-release
 * (`resumeCompletions`) and the release train releases it and closes its issue.
 */
export function heldByBaseDone(input: {
  /** The approved head of the work, which the checks and the review read. */
  sha: string
  mergedSha: string
  pullRequestUrl: string | null
  attempts: number
  agentSummary: string
  risk?: unknown
  pullRequestOnly: boolean
}): Record<string, unknown> {
  const risk = readRisk(input.risk)
  const common = {
    sha: input.sha,
    pullRequestUrl: input.pullRequestUrl,
    ...(risk ? { risk } : {}),
    mergedSha: input.mergedSha,
    heldByBase: true,
  }
  if (input.pullRequestOnly) {
    return {
      ...common,
      attempts: input.attempts,
      agentSummary: input.agentSummary,
      delivery: 'pull_request',
      integratedBy: 'pull_request',
    }
  }
  const pending: PendingCompletion = {
    integratedBy: 'person',
    attempts: input.attempts,
    agentSummary: input.agentSummary,
  }
  return { ...common, integratedBy: 'person', pendingCompletion: pending }
}

async function look(
  deps: AwaitCiDeps,
  row: typeof task.$inferSelect,
  result: AwaitCiResult,
  holding: Set<string>,
) {
  const verifiedSha = row.awaitingCiSha!
  const [done] = await deps.db
    .select({ id: stageEvent.id, detail: stageEvent.detail, at: stageEvent.at })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, row.id), eq(stageEvent.stage, 'done')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  const [runs] = await deps.db
    .select({ automatic: automaticRunsSincePerson() })
    .from(stageEvent)
    .where(eq(stageEvent.taskId, row.id))
    .groupBy(stageEvent.taskId)
  const number = pullNumber(row.pullRequestUrl)
  const { token } = await deps.github.installationToken(row.repository)
  const base = integrationBranch(await loadRepoConfig(deps.db, row.repository))
  const required = await deps.api.requiredChecks(row.repository, token, base)
  const blamed = blamedOnBase(done?.detail, verifiedSha)
  // What the task was delivered as, not what the repository says now: a change of setting moves no waiting task.
  const pullRequestOnly = deliveredAsPullRequest(done?.detail)
  const pull = await deps.api.readPullRequest(row.repository, token, number)
  // A deleted branch closes its pull request, so the branch is looked for only when it is closed unmerged.
  const branchGone =
    pull.state === 'closed' && !pull.merged
      ? (await deps.api.branchHead(row.repository, token, `factory/${row.issueNumber}`)) ===
        undefined
      : undefined
  const input: WaitingIntegration = {
    verifiedSha,
    pull,
    ...(branchGone === undefined ? {} : { branchGone }),
    required,
    reports: await deps.api.checkReports(row.repository, token, verifiedSha),
    blamedOnBase: blamed,
    waitedMs:
      (deps.now?.() ?? new Date()).getTime() - new Date(done?.at ?? row.createdAt).getTime(),
    automaticRuns: Number(runs?.automatic ?? 0),
    ...(row.integrationHeld
      ? {
          held:
            holding.has(row.repository) ||
            (await lineHolds(deps.db, row.repository, row.id)) ||
            (await fixGoesFirst(deps.db, row.repository, row.id)) ||
            (await conflictTurnHolds(deps.db, row.repository, row.id, deps.now?.()))
              ? ('holding' as const)
              : ('released' as const),
        }
      : {}),
    ...(pullRequestOnly ? { pullRequestOnly } : {}),
  }
  let step = decideWaitingIntegration(input)
  // The base is read only when a required check failed: whose failure it is is the question.
  if (step.kind === 'needs_base') {
    const baseReports = await readBase(deps, row.repository, token, base)
    step = decideWaitingIntegration({ ...input, baseReports })
  }
  if (done) await settleBase(deps, done, verifiedSha, blamed, step)
  const w: Waiting = {
    row,
    verifiedSha,
    number,
    token,
    done: (done?.detail ?? {}) as Record<string, unknown>,
    ...(pullRequestOnly ? { pullRequestOnly } : {}),
  }
  await take(deps, w, step, { required, base, result })
}

/** Takes the step decided for a waiting integration. */
async function take(
  deps: AwaitCiDeps,
  w: Waiting,
  step: WaitingStep,
  at: { required: string[]; base: string; result: AwaitCiResult },
) {
  const { row } = w
  const { result } = at
  // Nothing the factory starts pushes to a pull request in the merge queue: the push would take it out (#1625).
  if (pushesToBranch(step)) {
    const queued = await mergeQueueHold(
      deps.api,
      row.repository,
      w.token,
      w.number,
      row.pullRequestUrl ?? `#${w.number}`,
    )
    if (queued) {
      result.waiting += 1
      result.inMergeQueue.push({ taskId: row.id, reason: queued })
      return
    }
  }
  switch (step.kind) {
    case 'wait':
      result.waiting += 1
      if (step.baseRed) result.waitingOnBase.push(row.id)
      return
    case 'finish':
      if (w.pullRequestOnly) {
        if (await adoptPullRequestMerge(deps, w, step.mergedSha)) result.merged.push(row.id)
      } else if (await finish(deps, w, step.mergedSha)) result.merged.push(row.id)
      return
    case 'integrate':
      // Never for a repository that keeps the merge (`decideWaitingIntegration` gives none), and never merged here.
      if (w.pullRequestOnly)
        throw new Error('the factory integrates nothing in a repository that keeps the merge')
      if (await integrateHeld(deps, w, at)) result.merged.push(row.id)
      else result.waiting += 1
      return
    case 'send_back': {
      const note = await readFailure(deps, w, step.reports, result)
      // Off first: the new commit the agent pushes must not merge before the factory verifies it.
      await stopAutoMerge(deps, w)
      await deps.sendBack(row.id, note)
      result.sentBack.push(row.id)
      return
    }
    case 'merge_base':
      // Off first: the merge the run pushes is a new commit, verified and reviewed before it lands.
      await stopAutoMerge(deps, w)
      await deps.mergeBase(row.id, fixedBaseNote(at.base, step.checks))
      result.baseFixed.push(row.id)
      return
    case 'needs_base':
      throw new Error('the integration branch was read and the base is still asked for')
    case 'start_over':
      // The pull request is closed: no auto-merge to turn off, and no branch for the action to keep.
      await deps.sendBackConflict(row.id, at.base)
      result.startedOver.push(row.id)
      return
    case 'send_back_conflict':
      // Off first: the run merges the base into this pull request, and that merge must be verified before it lands.
      await stopAutoMerge(deps, w)
      await deps.sendBackConflict(row.id, at.base)
      result.conflictSentBack.push(row.id)
      return
    case 'person': {
      let said = step
      if (step.reports) {
        // Checks that still fail get the same evidence before a person is told.
        const note = await readFailure(deps, w, step.reports, result)
        said = { ...step, reason: `${step.reason}\n\n${evidenceOfNote(note)}`.slice(0, 3_000) }
      }
      if (await toPerson(deps, w, said)) result.toPerson.push(row.id)
    }
  }
}

/**
 * Looks at every task whose pull request waits for the integration branch's required checks, and takes
 * each one step further: see `decideWaitingIntegration`. A task that cannot be looked at (GitHub failed) is
 * recorded and looked at again on the next pass.
 */
export async function pollAwaitingIntegrations(deps: AwaitCiDeps): Promise<AwaitCiResult> {
  const result: AwaitCiResult = {
    merged: [],
    sentBack: [],
    startedOver: [],
    conflictSentBack: [],
    toPerson: [],
    waiting: 0,
    waitingOnBase: [],
    baseFixed: [],
    resumed: [],
    errors: [],
    unreadEvidence: [],
    inMergeQueue: [],
  }
  // First: an integration claimed and left incomplete is finished before anything new is claimed.
  await resumeCompletions(deps, result)
  const rows = await deps.db
    .select()
    .from(task)
    .where(and(eq(task.stage, 'done'), isNotNull(task.awaitingCiSha)))
    .orderBy(task.id)
  // Read once, so the integrations held out of one promotion all go in together once its hold ends, though
  // the first of them pins the promotion again and starts a new hold.
  const holding = await heldRepositories(deps.db, deps.now?.() ?? new Date())
  // The tasks of a repository wait on one integration branch: its head, checks and required checks are read
  // once a pass, not once a task (#232).
  const pass: AwaitCiDeps = { ...deps, api: passReads(deps.api) }
  for (const row of rows) {
    try {
      await look(pass, row, result, holding)
    } catch (error) {
      result.errors.push(`task ${row.id}: ${errorMessage(error)}`)
    }
  }
  return result
}

export type AdoptResult = {
  adopted: number[]
  /** What stopped a task on this pass; it is looked at again on the next one. */
  errors: string[]
}

/**
 * A person merged the pull request a handoff left, as the owner does with work the factory holds for them
 * (getloopscale/loopfactory#139): the task is integrated from that merge as from the factory's own, so the
 * pre-release is made and a release ships it and closes its issue. Nothing is merged here.
 */
export async function adoptMergedHandoffs(deps: IntegrationDeps): Promise<AdoptResult> {
  const result: AdoptResult = { adopted: [], errors: [] }
  const rows = await deps.db
    .select()
    .from(task)
    .where(and(eq(task.stage, 'handoff'), isNotNull(task.pullRequestUrl)))
    .orderBy(task.id)
  for (const row of rows) {
    try {
      if (await adopt(deps, row)) result.adopted.push(row.id)
    } catch (error) {
      result.errors.push(`task ${row.id}: ${errorMessage(error)}`)
    }
  }
  return result
}

/**
 * Whether the merge of a handed-over pull request was a person's: GitHub names an account that is not a bot and
 * not the factory's App, told by its user id (#1073). An unnamed merger is nobody's, never a person's.
 */
export function mergedByPerson(
  mergedBy: PullRequestMerger | undefined,
  botUserId: number | undefined,
): boolean {
  if (!mergedBy) return false
  if (botUserId !== undefined && mergedBy.id === botUserId) return false
  return mergedBy.type === 'User'
}

/** The finding of a handed-over pull request that was merged, and not by a person. */
export function handoffMergeFinding(
  taskId: number,
  url: string,
  mergedBy: PullRequestMerger | undefined,
  botUserId: number | undefined,
): Found {
  const who = !mergedBy
    ? 'GitHub did not say who merged it'
    : botUserId !== undefined && mergedBy.id === botUserId
      ? `the factory's own App (${mergedBy.login}) merged it, through an auto-merge an earlier pass turned on`
      : `${mergedBy.login} (${mergedBy.type}, id ${mergedBy.id}) merged it, which is not a person`
  return {
    key: `stalled:handoff_merge:${taskId}`,
    kind: 'stalled',
    subject: 'handoff_merge',
    taskId,
    ref: url,
    detail: `This work was held for a person to read and merge, and ${who}. Nobody read the change: read it on GitHub, then revert it there, or accept the merge with "Accept the merge" on this finding, which integrates the task from it. The task stays handed over until then.`,
  }
}

async function adopt(deps: IntegrationDeps, row: typeof task.$inferSelect): Promise<boolean> {
  if (outcome(row, 'merged_by_person').kind !== 'action') return false
  const number = pullNumber(row.pullRequestUrl)
  const { token } = await deps.github.installationToken(row.repository)
  const pull = await deps.api.readPullRequest(row.repository, token, number)
  if (!pull.merged || !pull.mergeCommitSha) return false
  const botUserId = 'botUserId' in deps ? deps.botUserId : appBotUserId()
  if (!mergedByPerson(pull.mergedBy, botUserId)) {
    // Not a person's merge, so not adopted as one: the hold of #139 was bypassed, and a person is told.
    const found = handoffMergeFinding(row.id, pull.url, pull.mergedBy, botUserId)
    if ((await raiseFinding(deps.db, found, deps.now?.() ?? new Date())) === 'opened') {
      console.warn(
        JSON.stringify({
          event: 'handoff_merged_by_app',
          taskId: row.id,
          repository: row.repository,
          pullRequest: number,
          mergedBy: pull.mergedBy ?? null,
        }),
      )
    }
    return false
  }
  // Claimed by its stage, so a second pass that sees the same merge does nothing.
  const pending = await claimHandoff(deps, row, pull, pull.mergeCommitSha, token, number, {
    mergedBy: pull.mergedBy,
  })
  if (!pending) return false
  await completeIntegration(deps, pending)
  return true
}

/** Claims a handed-over task from the merge of its pull request, with what its `handoff` event kept for the pre-release. */
async function claimHandoff(
  deps: IntegrationDeps,
  row: typeof task.$inferSelect,
  pull: { headSha: string },
  mergedSha: string,
  token: string,
  number: number,
  merge: { mergedBy?: PullRequestMerger; acceptedBy?: 'owner' },
): Promise<Claimed | null> {
  const [handed] = await deps.db
    .select({ detail: stageEvent.detail })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, row.id), eq(stageEvent.stage, 'handoff')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  const w: Waiting = {
    row,
    verifiedSha: pull.headSha,
    number,
    token,
    done: (handed?.detail ?? {}) as Record<string, unknown>,
  }
  return claimIntegration(deps.db, w, mergedSha, 'person', merge)
}

/** What accepting the merge of a handed-over pull request came to. */
export type Acceptance =
  /** Integrated from the merge: the pre-release is made, and the release train or a person releases it. */
  | { kind: 'integrated' }
  /** Claimed, and its completion failed: the next `integrate-after-ci` pass finishes it (`resumeCompletions`). */
  | { kind: 'pending'; error: string }
  /** The task was already integrated from a merge: nothing is left to accept. */
  | { kind: 'already' }
  /** Nothing was changed, for the reason a person reads. */
  | { kind: 'refused'; reason: string }

/**
 * The owner read the pull request of a handed-over task that GitHub merged on an account that is not a person's
 * (the `handoff_merge` finding, #1081) and accepts that merge: the task is integrated from it as
 * `adoptMergedHandoffs` integrates a person's merge, and the `done` event records `acceptedBy: 'owner'`. The pull
 * request is read again, so a stale page never integrates one that is not merged. Nothing is merged here.
 */
export async function acceptHandoffMerge(
  deps: IntegrationDeps,
  taskId: number,
): Promise<Acceptance> {
  const [row] = await deps.db.select().from(task).where(eq(task.id, taskId))
  if (!row) return { kind: 'refused', reason: 'this task does not exist' }
  if (row.stage !== 'handoff' && row.mergedSha) return { kind: 'already' }
  const allowed = outcome(row, 'merged_by_person')
  if (allowed.kind !== 'action') return { kind: 'refused', reason: allowed.reason }
  const number = pullNumber(row.pullRequestUrl)
  const { token } = await deps.github.installationToken(row.repository)
  const pull = await deps.api.readPullRequest(row.repository, token, number)
  if (!pull.merged || !pull.mergeCommitSha) {
    return {
      kind: 'refused',
      reason: 'its pull request is not merged: there is no merge to accept',
    }
  }
  const claimed = await claimHandoff(deps, row, pull, pull.mergeCommitSha, token, number, {
    mergedBy: pull.mergedBy,
    acceptedBy: 'owner',
  })
  if (!claimed) {
    return { kind: 'refused', reason: 'the task is no longer handed over' }
  }
  try {
    await completeIntegration(deps, claimed)
  } catch (error) {
    return { kind: 'pending', error: errorMessage(error) }
  }
  return { kind: 'integrated' }
}
