import type { PullRequestDetail } from '../github/pulls'

/** The state of a revert pull request as GitHub reports it (#1965). */
export type RevertState = 'open' | 'merged' | 'closed'

type Release = {
  id: number
  repository: string
  status: string
  tag: string | null
  startedAt: Date
}

const later = (a: Release, b: Release) =>
  a.startedAt.getTime() > b.startedAt.getTime() ||
  (a.startedAt.getTime() === b.startedAt.getTime() && a.id > b.id)

/**
 * The green watch of a later release of the same branch, which ends a red one, or null. Every watch is a
 * release on its repository's default branch, so the same repository is the same branch. The latest one is
 * named, since it is the one that says the branch is green now.
 */
export function supersededBy<W extends Release>(red: Release, watches: readonly W[]): W | null {
  let found: W | null = null
  for (const w of watches) {
    if (w.status !== 'green' || w.repository !== red.repository || !later(w, red)) continue
    if (!found || later(w, found)) found = w
  }
  return found
}

/** What a red watch's detail says once a later release ended it. */
export function recoveredDetail(detail: string | null, by: Release): string {
  const reason = `ended: ${by.tag ?? 'a later release'} of the same branch passed its watch (watch ${by.id})`
  return detail ? `${detail}; ${reason}` : reason
}

/** The number of the pull request a GitHub pull request URL points at, or null. */
export function revertNumber(url: string): number | null {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url)
  return match ? Number(match[1]) : null
}

/** A pull request's state in the three words the inbox uses. */
export function revertStateOf(pr: Pick<PullRequestDetail, 'state' | 'merged'>): RevertState {
  if (pr.merged) return 'merged'
  return pr.state === 'open' ? 'open' : 'closed'
}

/** The sentence a `main_red` item says about its revert pull request. */
export function revertSentence(revertUrl: string | null, state: RevertState | null): string {
  if (!revertUrl) return 'No revert pull request could be opened.'
  const number = revertNumber(revertUrl)
  const name = number === null ? 'The revert pull request' : `The revert pull request #${number}`
  switch (state) {
    case 'open':
      return `${name} is open.`
    case 'merged':
      return `${name} was merged.`
    case 'closed':
      return `${name} was closed without merging.`
    default:
      return `${name} was opened; its state has not been read yet.`
  }
}
