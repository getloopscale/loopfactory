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

/**
 * Why the factory may not push to the branch of pull request `number` of `repository` now, or undefined when it
 * may: the pull request is in its base's merge queue, and a push takes it out of the queue, throwing away the
 * owner's place there and the merge group's checks. Nothing the factory starts pushes to it until GitHub merges it
 * or the queue drops it. A failed read throws, rather than pushing past a queue it did not see.
 */
export async function mergeQueueHold(
  api: Pick<GithubApi, 'pullRequestInMergeQueue'>,
  repository: string,
  token: string,
  number: number,
  url: string,
): Promise<string | undefined> {
  if (!(await api.pullRequestInMergeQueue(repository, token, number))) return undefined
  return (
    `${url} is in the merge queue: a push to its branch would take it out of the queue and throw away its place ` +
    "and the merge group's checks, so the factory pushes nothing to it until GitHub merges it or the queue drops it."
  )
}
