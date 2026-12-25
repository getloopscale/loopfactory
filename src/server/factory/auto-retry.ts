import type { Retryable } from '../../shared/panel'

import { quotaResumesAt } from './quota-reset'
import { automaticRunsLeft } from './transitions'

const ENVIRONMENT_WAIT_MS = 5 * 60_000
const QUOTA_UNKNOWN_WAIT_MS = 60 * 60_000
/** How often a task blocked by an open issue checks again. The check reads issues, before any sandbox. */
const BLOCKED_WAIT_MS = 30 * 60_000
const AFTER_RESET_MS = 60_000
/** A red integration branch is fixed by a person or by an upstream release, which takes longer than an outage. */
const BASE_WAIT_MS = 30 * 60_000

export type FailureToRetry = {
  retryable: Retryable
  failedAt: Date
  /** The instant the quota comes back, as the failure recorded it. */
  resumesAt?: string
  /** The agent's own words for it, for a failure recorded before the instant was. */
  resetsAt?: string
  /** Automatic runs since a person last started the task. */
  automaticRetries: number
  /** The last time the blockers of a blocked task were read and found still open, if after it failed. */
  blockedCheckedAt?: string
}

/**
 * When a failed task runs again on its own, or nothing when it does not. A quota stop runs again once the
 * quota is back, and a task blocked by an open issue half an hour after its blockers were last read,
 * however often that takes, because waiting is what fixes them. An environment failure runs again with a
 * doubling wait, a limited number of times, and so do checks that fail on the integration branch too,
 * from half an hour. A failure of the work itself never does.
 */
export function retryAt(failure: FailureToRetry): Date | null {
  if (failure.retryable === 'deploy') return failure.failedAt
  const failed = failure.failedAt.getTime()
  if (failure.retryable === 'quota') {
    const stored = failure.resumesAt ? new Date(failure.resumesAt) : undefined
    const resumes =
      stored && !Number.isNaN(stored.getTime())
        ? stored
        : quotaResumesAt(failure.resetsAt, failure.failedAt)
    return new Date(resumes ? resumes.getTime() + AFTER_RESET_MS : failed + QUOTA_UNKNOWN_WAIT_MS)
  }
  // Waiting is what unblocks it, so it is not limited like an environment failure.
  if (failure.retryable === 'blocked') {
    return new Date(Math.max(failed, lastCheck(failure.blockedCheckedAt)) + BLOCKED_WAIT_MS)
  }
  if (failure.retryable === 'base' && automaticRunsLeft(failure.automaticRetries)) {
    return new Date(failed + BASE_WAIT_MS * 2 ** failure.automaticRetries)
  }
  if (failure.retryable === 'environment' && automaticRunsLeft(failure.automaticRetries)) {
    return new Date(failed + ENVIRONMENT_WAIT_MS * 2 ** failure.automaticRetries)
  }
  return null
}

/** A recorded check, as a time; one that is missing or not a date counts as never. */
function lastCheck(at: string | undefined): number {
  const time = at ? Date.parse(at) : Number.NaN
  return Number.isNaN(time) ? 0 : time
}

/** GitHub's refusal to merge a pull request that conflicts with its base, as the integration records it. */
const MERGE_CONFLICT = /Pull Request has merge conflicts/

/**
 * Whether a task the factory finished, but whose pull request GitHub refused to merge because it conflicts
 * with its base, runs again on its own. Its work started from a base that has moved since (another task
 * merged first), and starting again from the new one is what a person would do. It is limited like an
 * environment failure, so a pull request that conflicts every time goes to a person.
 */
export function rerunsAfterConflict(integrationError: unknown, automaticRetries: number): boolean {
  return isMergeConflict(integrationError) && automaticRunsLeft(automaticRetries)
}

/** Whether an integration error is GitHub's refusal to merge a pull request that conflicts with its base. */
export function isMergeConflict(integrationError: unknown): boolean {
  return typeof integrationError === 'string' && MERGE_CONFLICT.test(integrationError)
}
