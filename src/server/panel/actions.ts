import { issueRef } from '../factory/item-ref'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'

import type { Database } from '../db'
import type { ChangePlan } from '../factory/change-plan'
import {
  agentMessage,
  changePlan,
  decision,
  finding,
  question,
  repository,
  stageEvent,
  task,
  watch,
} from '../db/schema'
import type { GithubApp } from '../github/app'
import { integrationBranch } from '../factory/branches'
import { CONFLICT_NOTE_OPENING, withConflictFiles } from '../factory/merge-base'
import { release as promote, ReleaseRefused } from '../factory/deliver'
import type { PromotionApi } from '../github/promotion-api'
import type { GithubApi } from '../github/pulls'
import { holdPullRequest, pullRequestNumber } from '../factory/pull-request-hold'
import { mergeQueueHold } from '../factory/merge-queue'
import type { Bump } from '../factory/release'
import { answerMarker, takeBoardAnswer, type PollDeps } from '../factory/waiting'
import { latestSendBackDecision, pendingSendBack } from '../factory/send-back'
import { storedSession } from '../factory/agent-session'
import { fileOnce } from '../coordinator/file-once'
import { clearFinding } from '../factory/findings'
import { acceptHandoffMerge, deliveredAsPullRequest } from '../factory/await-ci'
import type { IssuesApi } from '../github/issues-api'
import { writeMerge, type MergeDetail, type MergeJobInput } from '../factory/merge-task'
import { heldFor } from '../factory/run'
import { deleteQueuedJobs } from '../ingest/withdraw'
import { itemIdentifier, squashTitle } from '../factory/run-support'
import { heldForEvaluation, heldForReview } from '../evals/cases'
import {
  outcome,
  stagesWhere,
  type Action,
  type Facts,
  type TransitionEvent,
} from '../factory/transitions'

/** A person asked for something the task's state does not allow. The panel shows the message. */
export class ActionRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ActionRefused'
  }
}

/**
 * GitHub did not answer the call that turns a task's auto-merge off before it is sent back (#1083): a 5xx, a rate
 * limit, a token it would not give. The send-back did not happen, and the caller decides who is told.
 */
export class AutoMergeNotStopped extends Error {
  constructor(
    readonly pullRequestUrl: string,
    readonly reason: string,
  ) {
    super(`GitHub did not turn auto-merge off on ${pullRequestUrl}: ${reason}`)
    this.name = 'AutoMergeNotStopped'
  }
}

/** The key of the finding of a review whose send-back GitHub's refusal stopped: one per task, the latest review's. */
export const reviewSendBackKey = (taskId: number) => `orphaned:review_send_back:${taskId}`

export type ActionDeps = {
  db: Database
  github: GithubApp
  api: GithubApi
  /** Queues `resume-task` for a question again, when the first job was lost. */
  enqueueResume: (input: { taskId: number; questionId: number }, key: string) => Promise<void>
  /** Frees a snapshot at the sandbox provider. */
  deleteSnapshot: (snapshotId: string) => Promise<void>
  /** Queues the run in the transaction that records the decision. */
  inTransaction: <T>(
    work: (
      tx: Database,
      enqueueRun: (
        input: {
          taskId: number
          decisionId?: number
          feedback?: string
          resume?: boolean
          mergeBase?: boolean
          fromReview?: boolean
          /** The note is the owner's guidance, and the run resumes the builder's stored session with it. */
          conversation?: boolean
        },
        key: string,
      ) => Promise<void>,
      /** Removes the run queued under `key` if no worker has taken it; answers whether it did. */
      dequeueRun?: (key: string) => Promise<boolean>,
      /** Queues `merge-task` for approved work in this transaction (the approval of a handed-over commit, #1685). */
      enqueueMerge?: (input: MergeJobInput, key: string) => Promise<void>,
    ) => Promise<T>,
  ) => Promise<T>
}

const NOTE_MAX = 4_000

/**
 * Moves a task from one of `from` to `intake` and records why, in one transaction with the decision
 * and the queued run. The stage is checked and changed by the same statement, so a double click
 * cannot queue two runs. A task that runs again is not resolved any more: what the new run finds decides.
 */
async function requeue(
  deps: Pick<ActionDeps, 'inTransaction'> & Partial<Pick<ActionDeps, 'github' | 'api'>>,
  taskId: number,
  from: string[],
  kind: 'request_changes' | 'retry' | 'automatic_retry' | 'automatic_changes',
  note: string,
  sha: string | null,
  rework?: Rework,
  /** The task must still be unmerged and unresolved when its stage changes (the owner's merge of the base). */
  unmerged = false,
  /**
   * The send-back is the owner's guidance to the agent (`conversation` event), not a request for changes: its
   * message is recorded in the same transaction, after checking under the task's lock that none waits for delivery.
   */
  conversation?: { text: string; messageId?: number },
  /**
   * An external effect that must follow the claim of the stage (retry's deletion of the branch): it runs only
   * once the conditional update moved the task, and before its run is queued, so a refusal leaves it undone.
   */
  afterClaim?: () => Promise<void>,
  /** The acceptance ids the owner waived in this send-back, already checked against the task's plan (#1684). */
  waive?: string[],
): Promise<number | null> {
  return deps.inTransaction(async (tx, enqueueRun) => {
    // What a person's send-back clears is kept on its intake, so withdrawing it can give it back. It is read
    // under a lock held until the commit, so a cron that changes it meanwhile waits and is never overwritten.
    const [locked] =
      kind === 'request_changes'
        ? await tx.select().from(task).where(eq(task.id, taskId)).for('update')
        : []
    // The integration may have finished between the panel's read and this lock: a merged task is not sent back,
    // so no run starts on work already integrated and the cron's `done` never lands after the intake.
    if (locked) {
      if (conversation) {
        mustAllow({ ...locked, conversation: 'guide' }, 'conversation', 'guide_agent')
        const [waiting] = await tx
          .select({ id: agentMessage.id })
          .from(agentMessage)
          .where(and(eq(agentMessage.taskId, taskId), eq(agentMessage.delivery, 'pending')))
          .limit(1)
        if (waiting) {
          throw new ActionRefused(
            'a message to the agent is still being delivered: wait until it ends',
          )
        }
      } else mustAllow(locked, 'request_changes')
    }
    const before = locked
      ? { resolvedSha: locked.resolvedSha, awaitingCiSha: locked.awaitingCiSha }
      : undefined
    // Read under the lock the stage change takes anyway, so the wait seen is the one the send-back ends.
    const [waiting] = locked
      ? [locked]
      : await tx
          .select({
            repository: task.repository,
            awaitingCiSha: task.awaitingCiSha,
            pullRequestUrl: task.pullRequestUrl,
          })
          .from(task)
          .where(eq(task.id, taskId))
          .for('update')
    // A new run ends any wait for the repository's checks: its pull request is not the one that merges.
    const moved = await tx
      .update(task)
      .set({ stage: 'intake', awaitingCiSha: null, integrationHeld: false, resolvedSha: null })
      .where(
        and(
          eq(task.id, taskId),
          inArray(task.stage, from as never),
          ...(unmerged ? [isNull(task.mergedSha), isNull(task.resolvedSha)] : []),
        ),
      )
      .returning({ id: task.id })
    if (moved.length === 0) {
      throw new ActionRefused(
        `this task cannot be ${kind.endsWith('changes') ? 'sent back' : 'retried'} now`,
      )
    }
    // Before the run is queued, in this transaction: a run that starts with auto-merge still on pushes a commit
    // GitHub merges once its checks pass, before the factory verifies or holds it (#1073).
    const stopped = waiting?.awaitingCiSha ? await stopAutoMerge(deps, waiting) : false
    if (afterClaim) await afterClaim()
    if (kind === 'automatic_retry' || kind === 'automatic_changes') {
      // Nobody decided this one, so no decision is recorded in anybody's name: the intake says it was the
      // factory's own, and the count of these is what stops it after a few. Changes carry their note to
      // the run as feedback, on the branch the agent already pushed.
      const changes = kind === 'automatic_changes' || (rework !== undefined && !rework.plain)
      const [event] = await tx
        .insert(stageEvent)
        .values({
          taskId,
          stage: 'intake',
          detail: {
            decision: changes ? 'request_changes' : 'retry',
            note,
            automatic: true,
            ...(rework?.preAgent ? { kept: true } : {}),
            ...(rework?.decisionId ? { decisionId: rework.decisionId } : {}),
            // A run that only merges the base is left out of the allowance of automatic runs (`panel/queries.ts`).
            ...(rework?.mergeBase ? { mergeBase: true } : {}),
          },
        })
        .returning({ id: stageEvent.id })
      await enqueueRun(queuedInput(taskId, note, changes, rework), `task-${taskId}-auto${event.id}`)
      return null
    }
    const [made] = await tx
      .insert(decision)
      .values({ taskId, kind, sha, note })
      .returning({ id: decision.id })
    await tx.insert(stageEvent).values({
      taskId,
      stage: 'intake',
      detail: {
        decision: kind,
        note,
        ...(kind === 'request_changes'
          ? { decisionId: made.id, restore: { ...before, autoMerge: stopped } }
          : {}),
        ...(waive && waive.length > 0 ? { waive } : {}),
      },
    })
    if (conversation) {
      const [written] = await tx
        .insert(agentMessage)
        .values({
          taskId,
          author: 'owner',
          text: conversation.text,
          mode: 'guide',
          delivery: 'delivered',
          answeredAt: new Date(),
        })
        .returning({ id: agentMessage.id })
      conversation.messageId = written.id
    }
    await enqueueRun(
      { taskId, decisionId: made.id, ...(conversation ? { conversation: true } : {}) },
      `task-${taskId}-d${made.id}`,
    )
    // A person's send-back is what a review whose send-back GitHub stopped asked for (#1083): its finding ends.
    if (kind === 'request_changes') await clearFinding(tx, reviewSendBackKey(taskId), new Date())
    return made.id
  })
}

/**
 * Turns off the auto-merge of the pull request a task waits on, before the task runs again (#1073). A pull request
 * GitHub merged meanwhile refuses the send-back: the work is integrated, and a run would start on it. Says whether
 * auto-merge was on, so withdrawing the send-back turns it on again (#1082).
 */
async function stopAutoMerge(
  deps: Partial<Pick<ActionDeps, 'github' | 'api'>>,
  waiting: { repository: string; pullRequestUrl: string | null },
): Promise<boolean> {
  const number = pullRequestNumber(waiting.pullRequestUrl)
  if (number === undefined) return false
  if (!deps.github || !deps.api) {
    throw new Error(
      'a task that waits for its checks is sent back only with GitHub to turn auto-merge off',
    )
  }
  const { github, api } = deps
  const url = waiting.pullRequestUrl ?? ''
  const pull = await github
    .installationToken(waiting.repository)
    .then(({ token }) => holdPullRequest(api, waiting.repository, token, number, { draft: false }))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      // A pull request that is gone (404) has no auto-merge left to stop.
      if (/^GitHub answered 404\b/.test(message)) return undefined
      throw new AutoMergeNotStopped(url, message)
    })
  if (pull?.merged) {
    throw new ActionRefused(
      `this work is already integrated: GitHub merged ${pull.url}, so it is not sent back`,
    )
  }
  return pull?.autoMerge === true
}

/**
 * Turns auto-merge on again, pinned to the commit the task waited on, for the withdrawal of a send-back that turned
 * it off (#1082): without it, `integrate-after-ci` reads a wait nothing will merge and hands the task to a person.
 * A pull request that is not open, or that GitHub will not put on auto-merge, refuses the withdrawal, so the
 * transaction gives nothing back and the send-back's run stays queued. It never merges anything itself.
 */
async function resumeAutoMerge(
  deps: Pick<ActionDeps, 'github' | 'api'>,
  repo: string,
  pullRequestUrl: string | null,
  sha: string,
) {
  const number = pullRequestNumber(pullRequestUrl)
  if (number === undefined) return
  const { token } = await deps.github.installationToken(repo)
  const pull = await deps.api.readPullRequest(repo, token, number)
  if (pull.merged || pull.state !== 'open') {
    throw new ActionRefused(
      `the pull request ${pull.url} is no longer open, so the wait cannot be given back`,
    )
  }
  if (pull.autoMerge) return
  try {
    await deps.api.enableAutoMerge(repo, token, number, sha)
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    throw new ActionRefused(
      `GitHub would not turn auto-merge on again for ${pull.url}, so the send-back stays: ${why}`,
    )
  }
}

/** Work a failed run left on its branch: what to change, and the decision it came from when a person asked. */
type Rework = {
  note: string
  decisionId?: number
  plain?: boolean
  /** The run merges the integration branch into the work branch itself, and no agent is given the note. */
  mergeBase?: boolean
  /** The note is the coordinator's decision on a review, not what failed checks reported. */
  fromReview?: boolean
  /** The run that failed never started an agent (its sandbox failed), so it was no attempt of the work. */
  preAgent: boolean
}

/** What an automatic run is queued with: the job reads it to know how the run starts (`runContinuation`). */
function queuedInput(taskId: number, note: string, changes: boolean, rework?: Rework) {
  if (rework?.mergeBase) return { taskId, mergeBase: true }
  if (rework?.plain) return { taskId, resume: true }
  if (!changes) return { taskId }
  if (rework?.decisionId) return { taskId, decisionId: rework.decisionId }
  return rework?.fromReview
    ? { taskId, feedback: note, fromReview: true }
    : { taskId, feedback: note }
}

/**
 * The work an automatic retry must keep. A run that was a rework (the latest intake was a request for
 * changes) keeps its note and, for a person's request, its decision, so the prompt is the one the person
 * caused. A run that pushed a branch keeps it too, even a first run, as a plain continuation: nothing was asked for, so no feedback is made up.
 */
async function workToKeep(
  deps: ActionDeps,
  row: typeof task.$inferSelect,
  token: string,
): Promise<Rework | undefined> {
  const [failed, before] = await deps.db
    .select({ stage: stageEvent.stage })
    .from(stageEvent)
    .where(
      and(
        eq(stageEvent.taskId, row.id),
        // A withdrawn send-back, and the copy of the stage it went back to, are not part of the run's story.
        sql`(${stageEvent.detail}->>'withdrawn') is distinct from 'true'`,
        sql`(${stageEvent.detail}->>'withdrawnDecisionId') is null`,
      ),
    )
    .orderBy(desc(stageEvent.id))
    .limit(2)
  const preAgent = failed?.stage === 'failed' && before?.stage === 'sandbox'
  const events = await deps.db
    .select({ stage: stageEvent.stage, detail: stageEvent.detail })
    .from(stageEvent)
    .where(
      and(
        eq(stageEvent.taskId, row.id),
        eq(stageEvent.stage, 'intake'),
        sql`(${stageEvent.detail}->>'withdrawn') is distinct from 'true'`,
      ),
    )
    .orderBy(desc(stageEvent.id))
    .limit(1)
  const detail = (events[0]?.detail ?? {}) as Record<string, unknown>
  if (detail.decision === 'request_changes' && typeof detail.note === 'string') {
    let decisionId = typeof detail.decisionId === 'number' ? detail.decisionId : undefined
    if (decisionId === undefined && detail.automatic !== true) {
      // An intake written before it named its decision: the person's latest request is the one.
      decisionId = await latestSendBackDecision(deps.db, row.id)
    }
    // A run that only merged the base runs again as one: given to the builder, its note would start an agent the
    // run never had, whose rules forbid the merge it is asked for.
    return {
      note: detail.note,
      decisionId,
      preAgent,
      ...(detail.mergeBase === true ? { mergeBase: true } : {}),
    }
  }
  const head = await deps.api.branchHead(row.repository, token, `factory/${row.issueNumber}`)
  return head ? { note: '', plain: true, preAgent } : undefined
}

async function load(db: Database, taskId: number) {
  const [row] = await db.select().from(task).where(eq(task.id, taskId))
  if (!row) throw new ActionRefused(`task ${taskId} does not exist`)
  return row
}

/**
 * Refuses a person's send-back, guidance or merge of the base while the task's pull request is in the merge queue
 * (#1625): the run it queues pushes to the branch, which takes the pull request out of the queue and throws away its
 * place and the merge group's checks. It may go once GitHub merges it or the queue drops it. A question GitHub does
 * not answer refuses too, rather than pushing past a queue nobody saw. A caller with no GitHub asks nothing.
 */
async function refuseWhileInMergeQueue(
  deps: Partial<Pick<ActionDeps, 'github' | 'api'>>,
  row: { repository: string; pullRequestUrl: string | null },
) {
  const number = pullRequestNumber(row.pullRequestUrl)
  if (number === undefined || !deps.github || !deps.api) return
  const url = row.pullRequestUrl!
  let held: string | undefined
  try {
    const { token } = await deps.github.installationToken(row.repository)
    held = await mergeQueueHold(deps.api, row.repository, token, number, url)
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    throw new ActionRefused(
      `GitHub did not say whether ${url} is in the merge queue, so nothing is pushed to it: ${why}. Try again in a moment.`,
    )
  }
  if (held) throw new ActionRefused(`${held} Try again once it leaves the queue.`)
}

/** Refuses, with the reason the transition table gives, an event the task's state does not allow. */
function mustAllow(row: Facts, event: TransitionEvent, only?: Action) {
  const decided = outcome(row, event)
  if (decided.kind !== 'action') throw new ActionRefused(decided.reason)
  // An event can lead to another action in another stage: a message to a working agent is not a guide.
  if (only !== undefined && decided.action !== only) {
    throw new ActionRefused('the agent of this task is working: wait until it stops, then guide it')
  }
}

/**
 * Approves the commit the pull request is at. The approval names that commit: if the branch moves
 * (a rework, a new push), it no longer covers it. `seen` is the commit the person approved: a head that moved
 * since is refused, naming both. A handed-over commit is taken to the integration branch in the same transaction
 * (#1685): the task enters `merge` pinned to it and `merge-task` is queued, as a run's approval does
 * (`Run.approved`). Work the factory never integrates on its own stays with the person (#1482).
 */
export async function approve(deps: ActionDeps, taskId: number, seen?: string) {
  const row = await load(deps.db, taskId)
  mustAllow(row, 'approve')
  // Only a task with a commit is approved.
  const sha = row.headSha!
  refuseMovedHead(seen, sha)
  if (row.stage !== 'handoff') {
    const [made] = await deps.db
      .insert(decision)
      .values({ taskId, kind: 'approve', sha, note: '' })
      .returning({ id: decision.id })
    return { decisionId: made.id, sha }
  }
  await refuseHeldWork(deps, row, sha)
  return deps.inTransaction(async (tx, _enqueueRun, _dequeueRun, enqueueMerge) => {
    if (!enqueueMerge)
      throw new Error('approving a handed-over commit needs a way to queue its merge')
    // Under the task's lock: a send-back, a cancel or a second approval meanwhile is seen here.
    const [locked] = await tx.select().from(task).where(eq(task.id, taskId)).for('update')
    if (!locked) throw new ActionRefused(`task ${taskId} does not exist`)
    mustAllow(locked, 'approve')
    if (locked.stage !== 'handoff') throw new ActionRefused('this task is no longer handed over')
    refuseMovedHead(sha, locked.headSha!)
    const handoff = await latestHandoff(tx, taskId)
    if (handoff.sha !== undefined && handoff.sha !== sha) {
      throw new ActionRefused(
        `the commit handed over was ${handoff.sha}, but the task's head is ${sha}: send it back or approve it again once it is handed over`,
      )
    }
    if (handoff.cause === 'agent_configuration') throw new ActionRefused(HELD_WORK)
    const [made] = await tx
      .insert(decision)
      .values({ taskId, kind: 'approve', sha, note: '' })
      .returning({ id: decision.id })
    await writeMerge(tx, enqueueMerge, taskId, handoffMergeDetail(locked, handoff, sha))
    return { decisionId: made.id, sha }
  })
}

const HELD_WORK =
  'this work changes what the factory never integrates on its own (the agent configuration or the quality gates): merge the pull request yourself, and the factory takes it to the release'

/** Refuses an approval of `seen` when the task's head is `head` now. */
function refuseMovedHead(seen: string | undefined, head: string) {
  if (seen !== undefined && seen !== head) {
    throw new ActionRefused(
      `the task's head moved from ${seen}, the commit you saw, to ${head}: read it again before approving`,
    )
  }
}

/** What the latest `handoff` of the task recorded, as far as an approval reads it. */
type Handoff = {
  sha?: string
  branch?: string
  cause?: string
  reason?: string
  attempts?: number
  costUsd?: number
  change?: MergeDetail['change']
  risk?: MergeDetail['risk']
}

async function latestHandoff(db: Database, taskId: number): Promise<Handoff> {
  const [event] = await db
    .select({ detail: stageEvent.detail })
    .from(stageEvent)
    .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'handoff')))
    .orderBy(desc(stageEvent.id))
    .limit(1)
  return (event?.detail ?? {}) as Handoff
}

/**
 * The hold of a run's approval (`heldFor`, #139) over what the handed-over commit changes against the integration
 * branch: whatever the cause of the handoff, agent configuration or a quality gate is not integrated by an approval.
 * A change GitHub does not list refuses too, rather than integrating what nobody checked.
 */
async function refuseHeldWork(deps: ActionDeps, row: typeof task.$inferSelect, sha: string) {
  const [config] = await deps.db
    .select({ baseBranch: repository.baseBranch })
    .from(repository)
    .where(eq(repository.fullName, row.repository))
  const base = integrationBranch(config ?? {})
  let paths: string[]
  try {
    const { token } = await deps.github.installationToken(row.repository)
    const changed = await deps.api.changedFiles(row.repository, token, base, sha)
    paths = changed.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]))
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    throw new ActionRefused(
      `GitHub did not list what ${sha} changes against ${base}, so it is not approved: ${why}. Try again in a moment.`,
    )
  }
  const held = heldFor(
    heldForEvaluation(row.repository, paths),
    heldForReview(row.repository, paths),
  )
  if (held) throw new ActionRefused(HELD_WORK)
}

/**
 * What an approved handed-over commit enters `merge` with. The handoff kept the branch, the cost and the size of
 * the change; the title is the one a run gives the squash commit. The pull request is the draft the handoff left,
 * which `merge-task` finds open and marks ready, so its body stays as the run wrote it.
 */
function handoffMergeDetail(
  row: typeof task.$inferSelect,
  handoff: Handoff,
  sha: string,
): MergeDetail {
  const summary = `Approved by the owner at ${sha} after it was handed over${
    handoff.reason ? `: ${handoff.reason}` : ''
  }`
  return {
    branch: handoff.branch ?? `factory/${row.issueNumber}`,
    sha,
    attempts: handoff.attempts ?? 0,
    costUsd: handoff.costUsd ?? row.costUsd,
    agentSummary: summary,
    reviewer: 'owner',
    approvedBy: 'owner',
    title: squashTitle(row.issueTitle, row.issueNumber, itemIdentifier(row)),
    issueTitle: row.issueTitle,
    pullRequestBody: summary,
    ...(handoff.change ? { change: handoff.change } : {}),
    ...(handoff.risk ? { risk: handoff.risk } : {}),
  }
}

/** Answer the exact question the owner saw, keeping the builder's checkout and remaining rework budget. */
export async function requestWaitingChanges(
  deps: Pick<PollDeps, 'db' | 'inTransaction'> & { answerTtlMs: number },
  taskId: number,
  questionId: number,
  note: string,
) {
  const text = note.trim()
  if (!text) throw new ActionRefused('say what should change')
  const [q] = await deps.db
    .select()
    .from(question)
    .where(and(eq(question.id, questionId), eq(question.taskId, taskId)))
  const refusal = 'this question is no longer waiting for changes'
  if (!q || q.origin !== 'agent') throw new ActionRefused(refusal)
  let decisionId: number | undefined
  const taken = await takeBoardAnswer(
    deps.inTransaction,
    q,
    { text, by: 'owner', verifiedOwner: true, requestChanges: true },
    new Date(),
    deps.answerTtlMs,
    async (tx) => {
      // The task is locked and the question claimed. A refusal rolls back both the answer and its job.
      const row = await load(tx, taskId)
      const next = outcome({ ...row, builderQuestion: q }, 'request_changes')
      if (next.kind !== 'action' || next.action !== 'resume_with_changes')
        throw new ActionRefused(refusal)
      const [made] = await tx
        .insert(decision)
        .values({ taskId, kind: 'request_changes', note: text, sha: row.headSha })
        .returning({ id: decision.id })
      decisionId = made.id
    },
  )
  if (!taken) throw new ActionRefused(refusal)
  return { decisionId }
}

/**
 * Sends a pull request back with a note. A new run starts from the branch the agent already pushed,
 * with the note in its prompt, and goes through the checks and the review again. A task with no branch
 * on GitHub (resolved with no change, or its branch deleted by a retry) starts from the integration
 * branch instead, as a first run does, with the same note.
 */
export async function requestChanges(
  deps: Pick<ActionDeps, 'db' | 'inTransaction'> & Partial<ActionDeps>,
  taskId: number,
  note: string,
  waive: string[] = [],
) {
  const text = note.trim()
  if (text === '') throw new ActionRefused('say what should change')
  const row = await load(deps.db, taskId)
  mustAllow(row, 'request_changes')
  const waived = await planIds(deps.db, taskId, waive)
  await refuseWhileInMergeQueue(deps, row)
  const decisionId = await requeue(
    deps,
    taskId,
    stagesWhere('request_changes', row),
    'request_changes',
    text.slice(0, NOTE_MAX),
    row.headSha,
    undefined,
    false,
    undefined,
    undefined,
    waived,
  )
  return { decisionId }
}

/**
 * The acceptance ids a send-back waives (#1684), once each, every one an id of the task's latest plan: a waiver of
 * an id the plan does not have is refused with the id, since the review would hold nothing different.
 */
async function planIds(db: Database, taskId: number, waive: string[]): Promise<string[]> {
  const ids = [...new Set(waive.map((id) => id.trim()).filter((id) => id !== ''))]
  if (ids.length === 0) return []
  const [latest] = await db
    .select({ plan: changePlan.plan })
    .from(changePlan)
    .where(eq(changePlan.taskId, taskId))
    .orderBy(desc(changePlan.id))
    .limit(1)
  const known = new Set(
    ((latest?.plan as ChangePlan | undefined)?.acceptance ?? []).map((a) => a.id),
  )
  const unknown = ids.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    throw new ActionRefused(`the task's plan has no acceptance ${unknown.join(', ')} to waive`)
  }
  return ids
}

/**
 * The owner's guidance to the agent of a done or handed-over task (`conversation` event, `guide` mode): the task
 * goes back through `intake` to `build` like a send-back, with the message as its note, and the run resumes the
 * builder's stored session with it. The checks and the review run on the result. A message that waits for its
 * delivery holds the session, so no guidance starts beside it.
 */
export async function guideTask(deps: ActionDeps, taskId: number, text: string) {
  const note = text.trim()
  if (note === '') throw new ActionRefused('say what the agent should do')
  const row = await load(deps.db, taskId)
  const facts: Facts = { ...row, conversation: 'guide' }
  mustAllow(facts, 'conversation', 'guide_agent')
  if (!(await storedSession(deps.db, { taskId, role: 'builder' }))) {
    throw new ActionRefused('the task kept no session of its agent to guide: ask instead')
  }
  await refuseWhileInMergeQueue(deps, row)
  const message: { text: string; messageId?: number } = { text: note.slice(0, NOTE_MAX) }
  const decisionId = await requeue(
    deps,
    taskId,
    stagesWhere('conversation', facts, 'guide_agent'),
    'request_changes',
    note.slice(0, NOTE_MAX),
    row.headSha,
    undefined,
    false,
    message,
  )
  return { decisionId: decisionId!, messageId: message.messageId! }
}

/**
 * Withdraws a send-back that has not started: the queued run goes, the task returns to the stage it was
 * in before the person sent it back, and the decision is recorded as withdrawn. Only a person's own
 * request for changes can be withdrawn, and only while its run waits in the queue.
 */
export async function withdrawSendBack(deps: ActionDeps, taskId: number) {
  const row = await load(deps.db, taskId)
  const pending = await pendingSendBack(deps.db, taskId)
  const facts: Facts = { ...row, sendBackPending: pending !== undefined }
  mustAllow(facts, 'withdraw_send_back')
  const { decisionId, back, previous } = pending!
  const { autoMerge, ...restore } = pending!.restore
  return deps.inTransaction(async (tx, _enqueueRun, dequeueRun) => {
    const moved = await tx
      .update(task)
      .set({ stage: back, ...restore })
      .where(and(eq(task.id, taskId), eq(task.stage, 'intake')))
      .returning({ id: task.id })
    // The run goes only while no worker holds its job, and only the job of this very decision: a run
    // already taken is not withdrawn, and the transaction ends here changing nothing.
    if (moved.length === 0 || !dequeueRun || !(await dequeueRun(`task-${taskId}-d${decisionId}`))) {
      throw new ActionRefused(
        'the run of this send-back already started, so it cannot be withdrawn',
      )
    }
    const [made] = await tx
      .insert(decision)
      .values({ taskId, kind: 'withdrawn', sha: row.headSha, note: '' })
      .returning({ id: decision.id })
    // The intake stays in the history, marked, so nothing rebuilds work from a note nobody wants.
    await tx
      .update(stageEvent)
      .set({ detail: sql`${stageEvent.detail} || '{"withdrawn": true}'::jsonb` })
      .where(
        and(
          eq(stageEvent.taskId, taskId),
          eq(stageEvent.stage, 'intake'),
          eq(stageEvent.id, sql`(select max(e.id) from stage_event e where e.task_id = ${taskId})`),
        ),
      )
    // The stage's own event is written again as it was, with its time, because what reads the latest
    // failed or done event (the reason, the retry schedule, the integration error) must still find it.
    const kept = (previous.detail ?? {}) as Record<string, unknown>
    await tx.insert(stageEvent).values({
      taskId,
      stage: back,
      detail: { ...kept, withdrawnDecisionId: decisionId },
      at: previous.at,
    })
    // Last, once the run is withdrawn: a refusal of GitHub rolls all of it back. An intake written before it said
    // whether auto-merge was on was sent back with it turned off, as every send-back of a wait since #1073 was.
    // A pull request in a repository that keeps the merge never gets auto-merge from the factory (#1550).
    if (restore.awaitingCiSha && autoMerge !== false && !deliveredAsPullRequest(kept)) {
      await resumeAutoMerge(deps, row.repository, row.pullRequestUrl, restore.awaitingCiSha)
    }
    return { decisionId: made.id, stage: back }
  })
}

/**
 * Starts a failed or handed-over task again from the beginning. Its branch is deleted (which also
 * closes its pull request) once the stage is claimed and before the run is queued, so the new run does
 * not collide with the old one, and a refused claim leaves the branch of the run that won it. A done task whose
 * pull request was never merged (GitHub refused it, as for a conflict with the base) is not delivered
 * either, so it may start again too.
 */
export async function retry(
  deps: ActionDeps,
  taskId: number,
  options: { fromFinding?: boolean; automatic?: boolean } = {},
) {
  const row = await load(deps.db, taskId)
  // A run the supervisor found stalled or lost is in a working stage, which retry otherwise refuses.
  const event = options.fromFinding ? 'retry_from_finding' : 'retry'
  mustAllow(row, event)
  // What makes a done task one to retry was read with its stage, so only a task read as done may be done.
  const allowed = stagesWhere(event, row).filter(
    (stage) => stage !== 'done' || row.stage === 'done',
  )
  const { token } = await deps.github.installationToken(row.repository)
  const deleteBranch = () =>
    deps.api.deleteBranch(row.repository, token, `factory/${row.issueNumber}`)
  // The coordinator's retry is the factory's own: no decision in anybody's name, and it counts as automatic.
  const kind = options.automatic ? 'automatic_retry' : 'retry'
  const decisionId = await requeue(
    deps,
    taskId,
    allowed,
    kind,
    '',
    row.headSha,
    undefined,
    false,
    undefined,
    deleteBranch,
  )
  return { decisionId }
}

/**
 * Delivers a failed or handed-over task that a person resolved another way: by hand, because the
 * factory may not touch the file, or by splitting the issue into items that were delivered. The note
 * says where, and the task is marked resolved at the integration branch's head, which holds that work.
 */
export async function resolveElsewhere(deps: ActionDeps, taskId: number, note: string) {
  const text = note.trim()
  if (text === '') throw new ActionRefused('say where the issue was resolved')
  const row = await load(deps.db, taskId)
  mustAllow(row, 'resolve')
  const [config] = await deps.db
    .select({ baseBranch: repository.baseBranch })
    .from(repository)
    .where(eq(repository.fullName, row.repository))
  const branch = integrationBranch(config ?? {})
  const { token } = await deps.github.installationToken(row.repository)
  const sha = await deps.api.branchHead(row.repository, token, branch)
  if (!sha) throw new ActionRefused(`${row.repository} has no ${branch} branch to resolve this at`)
  return deps.inTransaction(async (tx) => {
    const moved = await tx
      .update(task)
      .set({ stage: 'done', resolvedSha: sha })
      .where(and(eq(task.id, taskId), inArray(task.stage, stagesWhere('resolve', row))))
      .returning({ id: task.id })
    if (moved.length === 0)
      throw new ActionRefused('this task moved on before it could be resolved')
    const [made] = await tx
      .insert(decision)
      .values({ taskId, kind: 'resolve', sha, note: text.slice(0, NOTE_MAX) })
      .returning({ id: decision.id })
    await tx
      .insert(stageEvent)
      .values({ taskId, stage: 'done', detail: { decision: 'resolve', note: text } })
    return { decisionId: made.id, sha }
  })
}

/**
 * Ends a handed-over or failed task as not done, on the owner's word (#1732): the stage becomes `cancelled`, the
 * `cancelled` stage event names the owner and why, the task's queued jobs go, and its pull request that was never
 * merged (the draft a handoff left) is closed. The pull request is closed after the stage is claimed and inside the
 * same transaction, so a GitHub refusal leaves the task where it was. The branch stays: the factory label starts the
 * task over from it.
 */
export async function cancelTask(deps: ActionDeps, taskId: number, note: string) {
  const reason = note.trim()
  if (reason === '') throw new ActionRefused('say why this task will not be done')
  const row = await load(deps.db, taskId)
  mustAllow(row, 'cancel')
  const number = row.mergedSha ? undefined : pullRequestNumber(row.pullRequestUrl)
  return deps.inTransaction(async (tx) => {
    const moved = await tx
      .update(task)
      .set({ stage: 'cancelled' })
      .where(and(eq(task.id, taskId), inArray(task.stage, stagesWhere('cancel', row))))
      .returning({ id: task.id })
    if (moved.length === 0)
      throw new ActionRefused('this task moved on before it could be cancelled')
    await tx.insert(stageEvent).values({
      taskId,
      stage: 'cancelled',
      detail: { reason: reason.slice(0, NOTE_MAX), by: 'owner' },
    })
    await deleteQueuedJobs(tx, taskId)
    if (number !== undefined) {
      const { token } = await deps.github.installationToken(row.repository)
      await deps.api.closePullRequest(row.repository, token, number)
    }
    return { taskId, closedPullRequest: number ?? null }
  })
}

/**
 * Starts a failed task again because its failure passed by itself (a quota came back, an outage
 * ended), with no person asking. The same as `retry` but for the record: nothing is decided in
 * anybody's name.
 */
export async function retryAutomatically(deps: ActionDeps, taskId: number) {
  const row = await load(deps.db, taskId)
  // A done task whose pull request GitHub refused to merge is not delivered, so it may run again too.
  mustAllow(row, row.stage === 'failed' ? 'retry_due' : 'conflict_rerun')
  // A rework, or a run that pushed, repeats on its branch with its note; only a run that never pushed starts over.
  const { token } = await deps.github.installationToken(row.repository)
  if (row.stage === 'done' && (await mergesTheBase(deps, row, token))) return
  const rework = row.stage === 'failed' ? await workToKeep(deps, row, token) : undefined
  if (!rework) {
    await deps.api.deleteBranch(row.repository, token, `factory/${row.issueNumber}`)
  }
  await requeue(
    deps,
    taskId,
    [row.stage],
    'automatic_retry',
    rework?.note ?? '',
    row.headSha,
    rework,
  )
}

/**
 * What a run is told when its finished work conflicts with the integration branch, which moved after the
 * work was approved (another task merged first). Tasks of one repository often regenerate the same files,
 * so most of these conflicts are in generated files, which only their generator writes right.
 */
export function conflictNote(base: string, files: string[] = []): string {
  const note = [
    `${CONFLICT_NOTE_OPENING}${base}, which moved after this work was approved.`,
    `Merge it into this branch: git fetch origin ${base} && git merge origin/${base}.`,
    'Resolve each conflict keeping what both sides changed. A generated file (a reference, a map or docs a script writes) is regenerated with the script that writes it, never edited by hand; a budget or a version takes the value the merged code needs.',
    'Commit the merge and change nothing else.',
  ].join(' ')
  return withConflictFiles(note, files, NOTE_MAX)
}

/**
 * Sends a done task whose pull request conflicts with its base back to its own branch, to merge the base,
 * and answers whether it did. Approved work is kept: starting over would delete the branch and pay for the
 * whole run again (getloopscale/loopfactory#122). Without the branch there is nothing to keep.
 */
async function mergesTheBase(
  deps: ActionDeps,
  row: typeof task.$inferSelect,
  token: string,
): Promise<boolean> {
  const head = await deps.api.branchHead(row.repository, token, `factory/${row.issueNumber}`)
  if (!head) return false
  const [config] = await deps.db
    .select({ baseBranch: repository.baseBranch })
    .from(repository)
    .where(eq(repository.fullName, row.repository))
  const base = integrationBranch(config ?? {})
  // The run only merges (`Run.mergeBase`): the merge agent resolves the conflict, no builder session starts (#227).
  await requeue(deps, row.id, ['done'], 'automatic_changes', conflictNote(base), row.headSha, {
    note: conflictNote(base),
    mergeBase: true,
    preAgent: false,
  })
  return true
}

/**
 * Sends work back to its agent because the repository's required checks failed on it, with no person
 * asking. Like a request for changes, the run continues on the branch the agent pushed with the note as
 * feedback; like an automatic retry, nothing is decided in anybody's name. Only a task whose pull request
 * waits for those checks qualifies.
 */
export async function sendBackAutomatically(deps: ActionDeps, taskId: number, note: string) {
  const row = await load(deps.db, taskId)
  mustAllow(row, 'send_back_after_ci')
  await requeue(deps, taskId, ['done'], 'automatic_changes', note.slice(0, NOTE_MAX), row.headSha)
}

/**
 * Sends a task whose pull request waits for checks, and conflicts with its base, back to its own branch to
 * merge `base` (`send_back_conflict` in `factory/ci-wait.ts`). Without the branch there is nothing to keep,
 * and the task starts over from the base.
 */
export async function sendBackConflictAutomatically(
  deps: ActionDeps,
  taskId: number,
  base: string,
) {
  const row = await load(deps.db, taskId)
  mustAllow(row, 'send_back_after_ci')
  const { token } = await deps.github.installationToken(row.repository)
  const head = await deps.api.branchHead(row.repository, token, `factory/${row.issueNumber}`)
  if (!head) {
    await requeue(deps, taskId, ['done'], 'automatic_retry', '', row.headSha)
    return
  }
  await requeue(deps, taskId, ['done'], 'automatic_changes', conflictNote(base), row.headSha, {
    note: conflictNote(base),
    mergeBase: true,
    preAgent: false,
  })
}

/**
 * Runs a task again whose required checks failed only because the integration branch failed them too, now
 * that it passes them (`merge_base` in `factory/ci-wait.ts`), with no person asking. The run merges that
 * branch into the work branch itself, with no agent, and the merge goes through the checks and the review
 * like any work. The note is the record of why; no agent is given it. Only a task whose pull request waits
 * for those checks qualifies, as for a send-back after them.
 */
export async function mergeFixedBase(deps: ActionDeps, taskId: number, note: string) {
  const row = await load(deps.db, taskId)
  mustAllow(row, 'send_back_after_ci')
  const text = note.slice(0, NOTE_MAX)
  await requeue(deps, taskId, ['done'], 'automatic_changes', text, row.headSha, {
    note: text,
    mergeBase: true,
    preAgent: false,
  })
}

/**
 * Sends a handed-over task back to its agent because the coordinator decided so, with no person asking:
 * on its branch with the note as feedback, or, when `note` is empty, as a plain continuation of the branch
 * that goes through the checks and the review again. Like an automatic send-back, nothing is decided in
 * anybody's name; the coordinator's own record says why (`coordinator/apply.ts`).
 */
export async function sendBackByCoordinator(
  deps: ActionDeps,
  taskId: number,
  note: string,
  { fromReview = false }: { fromReview?: boolean } = {},
) {
  const row = await load(deps.db, taskId)
  mustAllow(row, 'coordinator_send_back')
  const from = stagesWhere('coordinator_send_back', row)
  const text = note.slice(0, NOTE_MAX)
  if (text === '') {
    await requeue(deps, taskId, from, 'automatic_retry', '', row.headSha, {
      note: '',
      plain: true,
      preAgent: false,
    })
    return
  }
  const rework = fromReview ? { note: text, fromReview, preAgent: false } : undefined
  await requeue(deps, taskId, from, 'automatic_changes', text, row.headSha, rework)
}

/**
 * Runs a handed-over task again only to merge the integration branch into its branch, because the coordinator
 * decided so: its pull request conflicts with that branch. The run merges it itself, with no agent (`Run.mergeBase`),
 * and the merge goes through the checks and the review like any work; a conflict fails the run with the files,
 * and the coordinator sends that back to the agent. The note is the record of why; no agent is given it.
 */
export async function mergeBaseByCoordinator(deps: ActionDeps, taskId: number, note: string) {
  const row = await load(deps.db, taskId)
  const { token } = await deps.github.installationToken(row.repository)
  const head = await deps.api.branchHead(row.repository, token, `factory/${row.issueNumber}`)
  const facts = { ...row, branchGone: !head }
  mustAllow(facts, 'coordinator_merge_base')
  const text = note.slice(0, NOTE_MAX)
  const from = stagesWhere('coordinator_merge_base', facts)
  await requeue(deps, taskId, from, 'automatic_changes', text, row.headSha, {
    note: text,
    mergeBase: true,
    preAgent: false,
  })
}

/**
 * The owner asks for the integration branch to be merged into a handed-over (or never merged) task's branch.
 * It queues the run the coordinator does (`mergeBase: true`: the factory merges, a conflict goes to the merge
 * agent, no builder session starts). The note is only the record of why; no agent is given it. The stage and
 * the absence of a merge are checked by the same statement that changes them.
 */
export async function mergeBaseByOwner(deps: ActionDeps, taskId: number) {
  const row = await load(deps.db, taskId)
  const { token } = await deps.github.installationToken(row.repository)
  const head = await deps.api.branchHead(row.repository, token, `factory/${row.issueNumber}`)
  const facts = { ...row, branchGone: !head }
  mustAllow(facts, 'merge_base_by_owner')
  await refuseWhileInMergeQueue(deps, row)
  const note = 'The owner asked for the integration branch to be merged.'
  const from = stagesWhere('merge_base_by_owner', facts)
  await requeue(
    deps,
    taskId,
    from,
    'automatic_changes',
    note,
    row.headSha,
    { note, mergeBase: true, preAgent: false },
    true,
  )
  return { queued: true }
}

/** What the rerun of a task's checks needs from GitHub. */
export type RerunApi = Pick<PromotionApi, 'failedChecks' | 'rerunFailedJobs'>

/**
 * Reruns the failed GitHub Actions jobs of the commit the task is at (the bare sha, never a coordinator identity),
 * once the transition table allows it. Answers which checks it reran; nothing failed there, or a refusal of GitHub,
 * is the action's refusal.
 */
export async function rerunChecksOf(
  row: Facts & { repository: string; headSha: string | null },
  token: string,
  ci: RerunApi,
  expectedSha: string,
): Promise<string> {
  mustAllow(row, 'coordinator_rerun_checks')
  const sha = row.headSha!
  // The coordinator's once-per-commit guard looked at `expectedSha`: a task that moved on is another commit.
  if (sha !== expectedSha) {
    throw new ActionRefused(
      `the task moved to ${sha.slice(0, 7)} since ${expectedSha.slice(0, 7)}, which the decision was about`,
    )
  }
  const failed = (await ci.failedChecks(row.repository, token, sha)).filter((run) => run.actions)
  if (failed.length === 0)
    throw new ActionRefused(`no failed GitHub Actions job on ${sha.slice(0, 7)}`)
  const names: string[] = []
  for (const run of failed) {
    const answer = await ci.rerunFailedJobs(row.repository, token, run.id)
    if (!answer.started) throw new ActionRefused(answer.refusal)
    names.push(run.name)
  }
  return `reran the failed jobs of ${names.join(', ')} on ${sha.slice(0, 7)}`
}

/** The coordinator reruns the failed jobs of a task's head (`coordinator/apply.ts`). */
export async function rerunChecksByCoordinator(
  deps: ActionDeps,
  taskId: number,
  ci: RerunApi,
  expectedSha: string,
) {
  const row = await load(deps.db, taskId)
  const { token } = await deps.github.installationToken(row.repository)
  return rerunChecksOf(row, token, ci, expectedSha)
}

/**
 * The factory answers the question of the builder that waits, as a comment on the issue. The comment's id is
 * what the coordinator records, and `poll-answers` takes only a comment with that id as the factory's answer.
 */
export async function answerByCoordinator(
  deps: ActionDeps,
  taskId: number,
  questionId: number,
  text: string,
): Promise<string> {
  const row = await load(deps.db, taskId)
  mustAllow(row, 'coordinator_answer')
  const [asked] = await deps.db.select().from(question).where(eq(question.id, questionId))
  if (!asked || asked.taskId !== taskId || asked.answer !== null || asked.origin !== 'agent') {
    throw new ActionRefused('this question is not waiting for an answer')
  }
  const reply = text.trim()
  if (reply === '') throw new ActionRefused('an answer says something')
  const { token } = await deps.github.installationToken(row.repository)
  // An earlier pass may have posted the answer and failed before recording it: that comment is the answer, not a second one.
  const posted = (
    await deps.api.listIssueComments(row.repository, token, row.issueNumber, asked.askedAt)
  ).find((c) => c.authorType === 'Bot' && c.body.includes(answerMarker(questionId)))
  if (posted) return posted.id
  return deps.api.commentOnIssue(
    row.repository,
    token,
    row.issueNumber,
    [
      answerMarker(questionId),
      `**The factory answers its own question** (task ${taskId}), from the issue and the code:`,
      '',
      reply.slice(0, 4_000),
    ].join('\n'),
  )
}

/**
 * Releases a task from the panel: its pull request is merged and a full release is published. The
 * click is the approval, so it is recorded as one. Everything the commit must satisfy is checked in
 * `release`, and a refusal is shown as it is.
 */
export async function releaseTask(deps: ActionDeps, taskId: number, bump: Bump) {
  await load(deps.db, taskId)
  try {
    return await promote(deps, taskId, { bump, actor: 'human' })
  } catch (error) {
    if (error instanceof ReleaseRefused) throw new ActionRefused(error.message)
    throw error
  }
}

/**
 * Says a person dealt with a red default branch (merged the revert, fixed it another way), so it
 * leaves the inbox. It changes nothing on GitHub.
 */
export async function acknowledgeWatch(deps: ActionDeps, watchId: number) {
  const done = await deps.db
    .update(watch)
    .set({ acknowledgedAt: new Date() })
    .where(and(eq(watch.id, watchId), eq(watch.status, 'red'), isNull(watch.acknowledgedAt)))
    .returning({ id: watch.id })
  if (done.length === 0)
    throw new ActionRefused('there is no red default branch waiting for you here')
  return { watchId }
}

/** What a person can do about a supervisor finding, and which findings each one is for. */
export type FindingAction =
  'retry' | 'resume' | 'delete_snapshot' | 'mark_revert_unknown' | 'accept_merge'

const ALLOWED: Record<FindingAction, string[]> = {
  retry: ['run', 'queued_run'],
  resume: ['answer_resume'],
  delete_snapshot: ['snapshot'],
  mark_revert_unknown: ['revert'],
  accept_merge: ['handoff_merge'],
}

/**
 * Resolves a finding the supervisor opened. The action must be one the finding's subject allows, and
 * the finding must still be open, so a stale page cannot, say, delete a snapshot nobody flagged. The
 * supervisor closes the finding on its next pass; it is closed here too so the panel is not stale.
 * `automatic` is the coordinator resolving it: a retry then records no decision in anybody's name.
 */
export async function resolveFinding(
  deps: ActionDeps,
  findingId: number,
  action: FindingAction,
  options: { automatic?: boolean } = {},
) {
  const [found] = await deps.db.select().from(finding).where(eq(finding.id, findingId))
  if (!found || found.resolvedAt) throw new ActionRefused('this finding is not open')
  if (!ALLOWED[action].includes(found.subject)) {
    throw new ActionRefused(`${action} is not something to do about a ${found.subject} finding`)
  }
  // Claimed before its side effect, so two calls at once act once; the claim is given back when the action fails.
  const claimedAt = new Date()
  const claimed = await deps.db
    .update(finding)
    .set({ resolvedAt: claimedAt })
    .where(and(eq(finding.id, findingId), isNull(finding.resolvedAt)))
    .returning({ id: finding.id })
  if (claimed.length === 0) throw new ActionRefused('this finding is not open')
  try {
    await act(deps, found, action, options)
  } catch (error) {
    await deps.db
      .update(finding)
      .set({ resolvedAt: null })
      .where(and(eq(finding.id, findingId), eq(finding.resolvedAt, claimedAt)))
    throw error
  }
  return { findingId }
}

/** The side effect of resolving a finding, once it is claimed. */
async function act(
  deps: ActionDeps,
  found: typeof finding.$inferSelect,
  action: FindingAction,
  options: { automatic?: boolean },
) {
  if (action === 'retry') {
    if (found.taskId === null) throw new ActionRefused('this finding has no task')
    await retry(deps, found.taskId, { fromFinding: true, automatic: options.automatic })
  } else if (action === 'resume') {
    const [asked] = await deps.db
      .select()
      .from(question)
      .where(eq(question.id, Number(found.ref)))
    if (!asked?.answer || asked.resumedAt)
      throw new ActionRefused('this question has nothing to resume')
    await deps.enqueueResume(
      { taskId: asked.taskId, questionId: asked.id },
      `resume-${asked.id}-again-${Date.now()}`,
    )
  } else if (action === 'delete_snapshot') {
    if (!found.ref) throw new ActionRefused('this finding names no snapshot')
    await deps.deleteSnapshot(found.ref)
  } else if (action === 'accept_merge') {
    await acceptMerge(deps, found.taskId)
  } else {
    // The revert may or may not have been opened. Say so, in the place a person reads it.
    const done = await deps.db
      .update(watch)
      .set({
        status: 'red',
        endedAt: new Date(),
        detail:
          'the revert was not confirmed opened: check the repository for a revert pull request',
      })
      .where(and(eq(watch.id, Number(found.ref)), eq(watch.status, 'reverting')))
      .returning({ id: watch.id })
    if (done.length === 0) throw new ActionRefused('this revert is no longer stuck')
  }
}

/**
 * The owner accepts the merge a `handoff_merge` finding names (#1081): the task is integrated from it. Only the
 * release follows the train, as after a person's merge. A completion that fails after the claim is finished by
 * the next `integrate-after-ci` pass, so the finding is closed all the same; a refusal leaves it open.
 */
async function acceptMerge(deps: ActionDeps, taskId: number | null) {
  if (taskId === null) throw new ActionRefused('this finding has no task')
  const accepted = await acceptHandoffMerge(
    { db: deps.db, github: deps.github, api: deps.api, releaseMode: undefined },
    taskId,
  )
  if (accepted.kind === 'refused') throw new ActionRefused(accepted.reason)
  if (accepted.kind === 'pending') {
    console.warn(
      JSON.stringify({ event: 'handoff_merge_accept_pending', taskId, error: accepted.error }),
    )
  }
}

/** What a person wrote on the pull request of work already integrated, which asks for a follow-up issue. */
export type FollowUpRequest = {
  taskId: number
  repository: string
  issueNumber: number
  /** How the task's item is named (`itemRef`); `#<issueNumber>` when absent. */
  item?: string
  /** Names the review or comment, so one that is delivered twice files one issue. */
  signature: string
  by: string
  text: string
}

/** The follow-up's title and body: a Linear task is named by its identifier, never by its negative ordinal. */
export function followUpText(request: FollowUpRequest) {
  const item = request.item ?? issueRef(request.issueNumber)
  return {
    title: `Follow-up of ${item}: a review on its pull request`,
    body: [
      `${request.by} wrote this on the pull request of ${item}, after its work was integrated:`,
      request.text.slice(0, NOTE_MAX).replace(/^/gm, '> '),
      `Follow-up of ${item}.`,
    ].join('\n\n'),
  }
}

/**
 * Files the follow-up issue for something a trusted person wrote on the pull request of integrated work, once
 * per review or comment (`fileOnce`). GitHub cannot commit with the database, so this runs after the delivery
 * is recorded; a delivery of the same review again finds the claim and files nothing.
 */
export async function openFollowUpIssue(
  deps: Pick<ActionDeps, 'db' | 'github'> & { issues: Pick<IssuesApi, 'createIssue'> },
  request: FollowUpRequest,
): Promise<{ filed: number } | { already: number | null }> {
  const { token } = await deps.github.installationToken(request.repository)
  const done = await fileOnce(
    deps.db,
    { signature: request.signature, repository: request.repository, now: new Date() },
    () =>
      deps.issues.createIssue(request.repository, token, {
        ...followUpText(request),
        labels: ['follow-up'],
      }),
  )
  return 'filed' in done ? { filed: done.filed.number } : { already: done.already }
}
