import type { GithubApi, OpenedPullRequest } from '../github/pulls'
import { GuardBlocked } from '../trust/guard'

type PullToOpen = Parameters<GithubApi['openPullRequest']>[2]

/** The pull request opened, and the policy that made the factory open it with the minimal body, if one did. */
export type OpenedReducing = {
  pull: OpenedPullRequest
  reduced?: { policy: string; reason: string }
}

/**
 * Opens the pull request with its full body, and with `minimalBody` when the trust guard refuses the full one
 * (#2029): the refusal is then in free text an agent wrote, which the minimal body leaves out. The minimal body
 * goes through the guard too, so a refusal of it, or of the title (which is never reduced), still fails the task.
 */
export async function openPullRequestReducing(
  api: Pick<GithubApi, 'openPullRequest'>,
  repo: string,
  token: string,
  pull: PullToOpen,
  minimalBody: string | undefined,
): Promise<OpenedReducing> {
  try {
    return { pull: await api.openPullRequest(repo, token, pull) }
  } catch (error) {
    if (!(error instanceof GuardBlocked) || !minimalBody || minimalBody === pull.body) throw error
    const opened = await api.openPullRequest(repo, token, { ...pull, body: minimalBody })
    return { pull: opened, reduced: { policy: error.policy, reason: error.reason } }
  }
}
