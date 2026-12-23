import type { Issue } from '../github/issues'

import { FACTORY_LABEL, type IngressDecision } from './decide'

/** What the factory needs to know of an issue as it is now, read from GitHub. */
export type CurrentIssue = { state: 'open' | 'closed'; labels: string[] }

/** Reads an issue as it is now. Throws when it cannot say: the delivery is then not recorded, and GitHub can send it again. */
export type IssueReader = (repository: string, issueNumber: number) => Promise<CurrentIssue>

/** What a delivery asks of an issue: its work, or that its task be cancelled because it was closed or lost the label. */
export type Asked = 'work' | 'issue_closed' | 'issue_unlabeled'

/** The issue a delivery is about and what it asks of it, or undefined for one that asks nothing of an issue's work. */
export function askedOf(
  decision: IngressDecision,
): { repository: string; issueNumber: number; asked: Asked } | undefined {
  if (decision.accept) {
    return { repository: decision.repository, issueNumber: decision.issueNumber, asked: 'work' }
  }
  if (!('intent' in decision)) return undefined
  const { intent } = decision
  if (intent.kind !== 'issue_closed' && intent.kind !== 'issue_unlabeled') return undefined
  return { repository: intent.repository, issueNumber: intent.issueNumber, asked: intent.kind }
}

/**
 * Whether the issue as it is now still says what the delivery said. A delivery is applied in the order it
 * arrives, and a replayed one hours later: an `unlabeled` that arrives after the label came back, or a
 * `labeled` for an issue closed since, is stale and changes no task.
 */
export function stillSays(asked: Asked, now: CurrentIssue, extra?: string): boolean {
  const labelled = now.labels.includes(FACTORY_LABEL) || (!!extra && now.labels.includes(extra))
  if (asked === 'issue_closed') return now.state === 'closed'
  if (asked === 'issue_unlabeled') return !labelled
  return now.state === 'open' && labelled
}

/** Why a stale delivery changed nothing, for `ingress.reason`. */
export function staleReason(
  asked: Asked,
  issueNumber: number,
  now: CurrentIssue,
  extra?: string,
): string {
  const as = `${now.state}, ${now.labels.includes(FACTORY_LABEL) ? 'with' : 'without'} the "${FACTORY_LABEL}" label`
  const other = extra
    ? `, ${now.labels.includes(extra) ? 'with' : 'without'} the "${extra}" label`
    : ''
  const what = asked === 'work' ? 'no task is taken' : 'nothing is cancelled'
  return `issue #${issueNumber} is now ${as}${other}: ${what}`
}

/**
 * The state of an issue read from GitHub. A read that does not say whether the issue is open is not a fact to
 * cancel or create a task on, so it throws instead of guessing.
 */
export function currentIssueOf(repository: string, issue: Issue): CurrentIssue {
  if (!issue.state) {
    throw new Error(`GitHub did not say whether ${repository}#${issue.number} is open`)
  }
  return { state: issue.state, labels: issue.labels }
}
