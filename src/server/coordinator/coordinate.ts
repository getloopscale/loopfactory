import { inArray } from 'drizzle-orm'

import type { Database } from '../db'
import { task } from '../db/schema'

import { applyDecision, type ApplyDeps } from './apply'
import { decide, seen, type CoordinatorOutcome, type Decision, type RecordedAction } from './decide'
import { unblock, type UnblockDeps } from './unblocker'
import { draftRedesign, draftScope, type DraftDeps, type ScopeDrafter } from './draft'
import { judgeSameDefect, type SameDefectDeps } from './review-same-defect'
import { judgeSecurity } from './security-judgement'
import { readExceptionFacts, readRecordedActions, type FactsDeps } from './exception-facts'
import { readCurrentReasons, readQueueFacts } from './queue-facts'
import { isHeld, recogniseQueue, testOf } from './queue-order'
import { holdingLines } from '../line/incident'

import { maintainHolds } from './queue-hold'
import { mergeQueueWait } from './merge-queue-wait'
import { recognise, type TaskException } from './exceptions'
import type { CoordinatorMode } from './mode'
import { readReleaseFacts, type ReleaseFactsDeps } from './release-facts'
import { recognisePublicationStall, recogniseRelease } from './release-train'

/**
 * What a decision of this pass adds to its task's history, as `readRecordedActions` reads it back: with `by`, so the
 * unblocker's limit counts an action it applied earlier in the same pass.
 */
export function recordedNow(
  exception: TaskException,
  decision: Decision,
  outcome: CoordinatorOutcome,
  at: Date,
): RecordedAction {
  return {
    exceptionKind: exception.kind,
    headSha: exception.head,
    action: decision.action,
    outcome,
    at,
    ...(decision.by === 'unblocker' ? { by: decision.by } : {}),
  }
}

export type PassResult = Record<CoordinatorOutcome, number>

/** What a pass needs: the panel's actions, the two GitHub writes of a scope, the drafter and the release mode. */
export type CoordinatorDeps = ApplyDeps &
  DraftDeps &
  Pick<UnblockDeps, 'unblocker'> &
  Pick<ReleaseFactsDeps, 'releaseMode'> &
  Pick<FactsDeps, 'ciChecks'> &
  Pick<SameDefectDeps, 'sameDefectJudge'> & {
    now?: () => Date
    /** The model that judges a `security` exception from the closed set; without one it is escalated. */
    judge?: ScopeDrafter
  }

/**
 * The exceptions of the tasks, then the release of each repository the train does not hold and the publication that
 * holds it for too long.
 */
async function exceptionsOf(deps: CoordinatorDeps): Promise<TaskException[]> {
  const ofTasks = (await readExceptionFacts(deps)).flatMap(recognise)
  const ofReleases = (await readReleaseFacts(deps)).flatMap((f) => [
    recogniseRelease(f),
    recognisePublicationStall(f),
  ])
  const ofQueues = (await readQueueFacts(deps)).map(recogniseQueue)
  // The queue first: a task that failed on the test must find its fix already moved when its turn comes.
  return [
    ...ofQueues.filter((e): e is TaskException => e !== undefined),
    ...ofTasks,
    ...ofReleases.filter((e): e is TaskException => e !== undefined),
  ]
}

/** The repository of each task an exception names. */
async function repositoriesOf(db: Database, exceptions: TaskException[]) {
  const ids = [...new Set(exceptions.map((e) => e.taskId))]
  if (ids.length === 0) return new Map<number, string>()
  const rows = await db
    .select({ id: task.id, repository: task.repository })
    .from(task)
    .where(inArray(task.id, ids))
  return new Map(rows.map((r) => [r.id, r.repository]))
}

/**
 * One pass of the coordinator: it reads the facts, recognises the exceptions (a repository's release
 * included), decides one action for each one not yet decided on its head, has a model draft the text of a
 * `scope` or a `redesign` (`draft.ts`, in `trial` too), and applies it (`apply.ts`). A `review_plateau` whose last three
 * rounds a judge finds to be one defect class is a `review_same_defect` (`review-same-defect.ts`). A repository whose release mode is
 * `trial` gets its release decided and recorded as in `trial`, whatever the coordinator's mode. An action
 * decided in this pass counts for the next exception of the same task, so the limit of applied actions holds
 * within a pass too.
 */
export async function coordinate(
  deps: CoordinatorDeps,
  mode: CoordinatorMode,
): Promise<PassResult> {
  const result: PassResult = {
    applied: 0,
    trial: 0,
    refused: 0,
    failed: 0,
    escalated: 0,
    deferred: 0,
  }
  // A hold made in `auto` lasts until its fix ends, whatever the mode is now, and a failed read of the
  // exceptions does not keep it from ending.
  const held = await maintainHolds(deps.db)
  if (mode === 'off') return result
  const exceptions = await exceptionsOf(deps)
  const repositories = await repositoriesOf(deps.db, exceptions)
  const reasons = await readCurrentReasons(deps.db, [...new Set(exceptions.map((e) => e.taskId))])
  const recorded = await readRecordedActions(deps.db, [...new Set(exceptions.map((e) => e.taskId))])
  const lines = await holdingLines(deps.db)
  for (const exception of exceptions) {
    // The fix of this failure is on its way: the task waits for it, not sent back to fail the same way.
    const repository = repositories.get(exception.taskId)
    // A stopped line does only its fix (`line/`): sending a task back, scoping or releasing waits for it.
    if (
      repository !== undefined &&
      lines.has(repository) &&
      lines.get(repository) !== exception.taskId
    )
      continue
    const reason = reasons.get(exception.taskId)
    if (isHeld(exception, repository, held, reason === undefined ? [] : [reason])) continue
    const forTask = recorded.get(exception.taskId)!
    const applying = exception.trialOnly ? 'trial' : mode
    if (seen(exception, forTask, applying)) continue
    // A plateau decided on this head as one defect class is not judged again.
    const sameDefect = { ...exception, kind: 'review_same_defect' as const }
    if (exception.kind === 'review_plateau' && seen(sameDefect, forTask, applying)) continue
    const now = deps.now?.() ?? new Date()
    const recognised = await judgeSameDefect(deps, exception)
    const judged = await judgeSecurity(deps.judge, recognised)
    const unblocked = await unblock(deps, judged, decide(judged, forTask, now), forTask)
    // Before any draft: a push to a pull request in the merge queue would take it out, so it waits (#1625).
    const decided = await mergeQueueWait(deps, judged, unblocked, forTask)
    const decision = await draftRedesign(deps, judged, await draftScope(deps, judged, decided))
    const outcome = await applyDecision(deps, judged, decision, applying)
    forTask.push(recordedNow(judged, decision, outcome, now))
    result[outcome] += 1
    if (decision.action === 'prioritise' && outcome === 'applied') {
      held.push({ repository: repositories.get(exception.taskId)!, test: testOf(exception.head) })
    }
  }
  return result
}
