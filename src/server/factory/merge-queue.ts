import type { GithubApi } from '../github/pulls'

/**
 * Why the factory may not merge into `branch` of `repository`, or undefined when it may: a branch whose
 * rulesets require a merge queue takes a pull request only through that queue, with the queue's own method.
 * The factory does not enqueue pull requests, so it never turns on auto-merge or merges there itself; it
 * refuses with this reason and leaves the pull request open for a person to merge through the queue.
 */
export async function mergeQueueRefusal(
  api: Pick<GithubApi, 'mergeQueue'>,
  repository: string,
  token: string,
  branch: string,
): Promise<string | undefined> {
  const queue = await api.mergeQueue(repository, token, branch)
  if (!queue) return undefined
  return (
    `${branch} of ${repository} merges through a merge queue (${queue.mergeMethod.toLowerCase()}), and the ` +
    'factory does not enqueue pull requests: it never turns on auto-merge or merges there itself. Merge the ' +
    `pull request through the queue, or remove the merge queue from the ruleset of ${branch}.`
  )
}
