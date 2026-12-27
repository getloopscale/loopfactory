import { eq } from 'drizzle-orm'

import type { Database } from '../db'
import { task } from '../db/schema'
import { mergeQueueHold } from '../factory/merge-queue'
import { pullRequestNumber } from '../factory/pull-request-hold'
import type { GithubApp } from '../github/app'
import type { GithubApi } from '../github/pulls'

import type { CoordinatorActionKind, Decision, RecordedAction } from './decide'
import type { TaskException } from './exceptions'

/**
 * The actions that push to the task's branch (a send-back, a merge of the base, a review again, a scope or a
 * redesign that sends it back) or delete it (a retry from a finding). Either one takes its pull request out of the
 * merge queue.
 */
export const PUSHING_ACTIONS: readonly CoordinatorActionKind[] = [
  'send_back',
  'merge_base',
  'review_again',
  'retry_from_finding',
  'scope',
  'redesign',
]

/**
 * The decision once the merge queue is asked: one that pushes to the branch of a pull request in the queue (`held`,
 * the reason) becomes a `wait` (#1625). A `wait` is recorded as deferred, so the next pass decides again and acts as
 * before once the queue drops it. A wait already recorded on this exception and head makes this one quiet.
 */
export function queuedDecision(
  exception: TaskException,
  decision: Decision,
  held: string | undefined,
  recorded: RecordedAction[],
): Decision {
  if (held === undefined || !PUSHING_ACTIONS.includes(decision.action)) return decision
  const waitedBefore = recorded.some(
    (r) =>
      r.action === 'wait' && r.exceptionKind === exception.kind && r.headSha === exception.head,
  )
  return {
    action: 'wait',
    reason: `the ${decision.action} would push to the task's branch, and ${held}`,
    ...(waitedBefore ? { quiet: true as const } : {}),
  }
}

export type MergeQueueWaitDeps = {
  db: Database
  github: Pick<GithubApp, 'installationToken'>
  api: Pick<GithubApi, 'pullRequestInMergeQueue'>
}

/**
 * Asks GitHub whether the task's pull request is in the merge queue, only for a decision that would push to its
 * branch, and turns that decision into a `wait` when it is. A question GitHub does not answer waits too, naming
 * why, rather than pushing past a queue the coordinator did not see.
 */
export async function mergeQueueWait(
  deps: MergeQueueWaitDeps,
  exception: TaskException,
  decision: Decision,
  recorded: RecordedAction[],
): Promise<Decision> {
  if (!PUSHING_ACTIONS.includes(decision.action)) return decision
  const [row] = await deps.db
    .select({ repository: task.repository, pullRequestUrl: task.pullRequestUrl })
    .from(task)
    .where(eq(task.id, exception.taskId))
  const number = pullRequestNumber(row?.pullRequestUrl ?? null)
  if (!row || number === undefined) return decision
  let held: string | undefined
  try {
    const { token } = await deps.github.installationToken(row.repository)
    held = await mergeQueueHold(deps.api, row.repository, token, number, row.pullRequestUrl!)
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    held = `whether ${row.pullRequestUrl} is in the merge queue could not be read (${why}): nothing is pushed to it until it is`
  }
  return queuedDecision(exception, decision, held, recorded)
}
