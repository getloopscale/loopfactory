import type { FetchLike } from './app'
import { gated } from './rate-limit'
import { retryRead } from './retry-read'
import { trackerFor } from '../work-source/tracker'
import { guardOutput, type OutputGuard } from '../trust/guard'

export type CheckRun = {
  name: string
  headSha: string
  conclusion: 'success' | 'failure'
  title: string
  summary: string
}

export type IssueComment = {
  id: string
  body: string
  author: string
  /** `User` or `Bot`: a bot's comment is never an answer. */
  authorType: string
  /** GitHub's numeric id of the author, which tells the factory's own App from a bot that looks like it. */
  authorId?: number
  /** The author's relation to the repository: `OWNER`, `MEMBER`, `COLLABORATOR`, `NONE`... */
  association: string
  createdAt: Date
}

export type ReleaseInput = {
  tag: string
  /** The commit the tag is created on. */
  sha: string
  name: string
  body: string
  prerelease: boolean
}

export type CreatedRelease = { id: number; tag: string; url: string }

export type PullRequestState = {
  number: number
  url: string
  headSha: string
  draft: boolean
  state: 'open' | 'closed'
  merged: boolean
  /** When it was merged, for a merged one. */
  mergedAt?: Date
  /** The branch it goes into. */
  baseRef: string
  /** `owner/name` of the repository the head branch lives in; undefined when that fork was deleted. */
  headRepo: string | undefined
}

/** An open pull request, with the branch and repository it comes from and the branch it goes into. */
export type OpenPullRequest = {
  number: number
  url: string
  headSha: string
  headRef: string
  /** `owner/name` of the repository the head branch lives in; undefined when that fork was deleted. */
  headRepo: string | undefined
  baseRef: string
  draft: boolean
}

/**
 * A file a comparison lists: where it is on the head, how the head changed it since the merge base
 * (`added`, `modified`, `removed`, `renamed`...), and the name it had before a rename.
 */
export type ChangedFile = { path: string; status: string; previousPath?: string }

/** One file of a pull request with what it changes. `patch` is missing for a binary file or one too large for GitHub to show. */
export type PullRequestFile = ChangedFile & { additions: number; deletions: number; patch?: string }

/** One file a comparison of two commits changes. `patch` is missing for a binary file or one too large for GitHub to show. */
export type ComparedFile = ChangedFile & { patch?: string }

/** The files two commits differ by, and whether GitHub listed fewer than there are (#2041). */
export type ComparedChange = { files: ComparedFile[]; truncated: boolean }

/** The files of a pull request, and whether it has more than the ones listed. */
export type PullRequestFiles = { files: PullRequestFile[]; truncated: boolean }

/** The most files of a pull request the panel reads: three pages of GitHub's listing. */
export const MAX_PULL_REQUEST_FILES = 300

/** A branch as its comparison with another reads: its head, how far ahead it is, and when the head was committed. */
export type BranchAhead = { sha: string; aheadBy: number; committedAt: Date }

/** A full release a repository published, as its own release workflow names it. */
export type PublishedRelease = { tag: string; url: string; publishedAt: Date }

/** A workflow run a pushed tag started. */
export type TagWorkflowRun = {
  name: string
  /** `queued`, `in_progress` or `completed`. */
  status: string
  /** How a completed run ended; null while it runs. */
  conclusion: string | null
  /** The commit the run is on: what the tag points at. */
  headSha: string
  url: string
}

/** The conclusions of a failed check run, as `watch.ts` reads them. */
const BROKEN_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure'])

/** The most pages of 100 reports `commitChecks` reads of one commit before it says it could not read them all. */
const MAX_CHECK_PAGES = 20

/** The most pages of 100 entries a list (tags, releases, comments) is read to before it says it could not read them all. */
const MAX_LIST_PAGES = 20

export type CommitChecks = {
  checkRuns: { name: string; status: string; conclusion: string | null; url?: string }[]
  /** The combined state of the older commit statuses. `none` when there are no statuses at all. */
  statuses: 'success' | 'failure' | 'error' | 'pending' | 'none'
  /** Each commit status by its context, the latest state of each. */
  statusContexts?: { context: string; state: string }[]
}

/**
 * A pull request the factory asked for. `draft` and `title` are what it holds on GitHub, known only for
 * one that was already open: one the call opened is as it was asked for.
 */
export type PullRequest = { number: number; url: string; draft?: boolean; title?: string }

/** A commit `createCommit` makes: its parent, its message and the whole text of each file it writes. */
export type NewCommit = {
  parent: string
  message: string
  files: { path: string; content: string }[]
}

/** An open pull request as `openPullRequestsInto` lists it. */
export type TitledPullRequest = OpenPullRequest & { title: string }

/** A pull request `openPullRequest` opened or found, with the branch it goes into and where its head lives. */
export type OpenedPullRequest = PullRequest & {
  /** The branch it goes into. */
  baseRef: string
  /** `owner/name` of the repository the head branch lives in; undefined when that fork was deleted. */
  headRepo: string | undefined
}

/**
 * Why a pull request is not the one the factory expects, or undefined when it is: it must go into `base`
 * and come from a branch of `repository` itself, never a fork. A lookup by head names only a branch, so
 * this is checked before anything marks, pins or merges what it found.
 */
export function pullRequestMismatch(
  pull: { number: number; baseRef: string; headRepo: string | undefined },
  expected: { repository: string; base: string },
): string | undefined {
  if (pull.headRepo === undefined)
    return `pull request #${pull.number} comes from a repository that no longer exists, not from ${expected.repository}`
  if (pull.headRepo.toLowerCase() !== expected.repository.toLowerCase())
    return `pull request #${pull.number} comes from ${pull.headRepo}, not from ${expected.repository}`
  if (pull.baseRef !== expected.base)
    return `pull request #${pull.number} goes into ${pull.baseRef}, not into ${expected.base}`
  return undefined
}

/** A pull request read by its number, as the wait for the repository's checks needs it. */
export type PullRequestDetail = {
  /** The branch GitHub evaluated mergeability against. */
  baseRef?: string
  number: number
  url: string
  state: 'open' | 'closed'
  merged: boolean
  /** The commit the merge made on the base, and when, for a merged one. */
  mergeCommitSha?: string
  mergedAt?: Date
  headSha: string
  /** Whether GitHub will merge it on its own once the required checks pass. */
  autoMerge: boolean
  /** GitHub's word for whether it can merge: `dirty` is a conflict with the base. */
  mergeableState: string
  /** Whether it is a draft, which GitHub never merges. A reader that does not say is not known to be one. */
  draft?: boolean
  /** Who merged it, for a merged one GitHub names a merger of: an App merges as its `<slug>[bot]` user. */
  mergedBy?: PullRequestMerger
}

/** The account GitHub says merged a pull request. `id` is what tells the factory's App, never `login`. */
export type PullRequestMerger = { login: string; id: number; type: string }

/**
 * One check on a commit, a check run or a commit status, reduced to what decides a merge. A skipped or
 * neutral run passes, as GitHub counts it for a required check. `detail` is what the check said about itself.
 */
export type CheckReport = {
  name: string
  state: 'success' | 'failure' | 'pending'
  detail: string
  url: string
}

/** GitHub would not turn auto-merge on, so the pull request would never merge on its own. */
export class AutoMergeRefused extends Error {
  /**
   * GitHub refused because the pull request is already mergeable: in clean status (its required checks passed
   * before auto-merge was asked for) or in unstable status (they passed and only a check the branch does not
   * require is red or pending). There is nothing to wait for, so it can be merged right away; the merge itself
   * still goes through the branch protection.
   */
  readonly pullRequestIsClean: boolean
  /** GitHub refused because the pull request is a draft: marked ready for review, it can be asked again. */
  readonly pullRequestIsDraft: boolean

  constructor(repo: string, number: number, why: string) {
    super(
      `GitHub would not turn auto-merge on for ${repo}#${number}: ${why}. The integration branch requires status checks, so the factory waits for them through auto-merge: enable "Allow auto-merge" and "Allow merge commits" in the repository settings, and let the GitHub App write pull requests.`,
    )
    this.name = 'AutoMergeRefused'
    this.pullRequestIsClean = why.includes('clean status') || why.includes('unstable status')
    this.pullRequestIsDraft = why.toLowerCase().includes('draft')
  }
}

/**
 * Turns auto-merge on, pinned to `sha`, and says what follows. `waiting`: GitHub merges once the required
 * checks pass. `mergeable`: GitHub refused because the pull request is already clean or unstable, so the caller merges
 * it itself, pinned to the same commit. When GitHub refused because the pull request is a draft and the
 * caller gave a way to mark it ready, it is marked and asked once more. Any other refusal is thrown as it
 * came.
 */
export async function autoMergeOrMergeable(
  api: Pick<GithubApi, 'enableAutoMerge'>,
  pull: { repo: string; token: string; number: number; sha: string },
  markReady?: () => Promise<void>,
): Promise<'waiting' | 'mergeable'> {
  try {
    await api.enableAutoMerge(pull.repo, pull.token, pull.number, pull.sha)
    return 'waiting'
  } catch (error) {
    if (!(error instanceof AutoMergeRefused)) throw error
    if (error.pullRequestIsClean) return 'mergeable'
    if (!error.pullRequestIsDraft || !markReady) throw error
    await markReady()
    // Without a way to mark it ready this time, so a second refusal is thrown.
    return autoMergeOrMergeable(api, pull)
  }
}

/** What a handoff puts before the title of the draft pull request it leaves for a person. */
export const NEEDS_A_PERSON = '[needs a person] '

/**
 * The title a pull request gets when it is marked ready for review before approved work is integrated,
 * or nothing when it is not a draft and so needs no call at all. A draft is what a handoff left: its
 * title comes back without the handoff prefix, and `fallback` stands in for a title GitHub did not give.
 */
export function titleToRestore(
  pull: { draft?: boolean; title?: string },
  fallback: string,
): string | undefined {
  if (!pull.draft) return undefined
  const title = pull.title ?? fallback
  return title.startsWith(NEEDS_A_PERSON) ? title.slice(NEEDS_A_PERSON.length) : title
}

/**
 * What a repository's own settings say that the factory depends on. GitHub leaves the two merge settings
 * out for a token it does not show them to, and then they are undefined: not known, which is not "off".
 */
export type RepositorySettings = {
  hasIssues: boolean
  defaultBranch: string
  /** "Allow auto-merge". */
  allowAutoMerge: boolean | undefined
  /** "Allow merge commits". */
  allowMergeCommit: boolean | undefined
}

/**
 * A merge queue a branch's rulesets put in front of it: GitHub merges a pull request there only through the
 * queue, with the queue's own method, and refuses auto-merge and a direct merge.
 */
export type MergeQueue = { mergeMethod: string }

export type GithubApi = {
  /** The settings of the repository the factory depends on. */
  repositorySettings(repo: string, token: string): Promise<RepositorySettings>
  /** Whether a label exists in the repository. */
  labelExists(repo: string, token: string, name: string): Promise<boolean>
  /** The last commits of a branch, newest first, at most `count` of them. */
  recentCommits(repo: string, token: string, branch: string, count: number): Promise<string[]>
  /** The head commits of the pull requests into `base` that changed last, open or not, at most `count`. */
  recentPullRequestHeads(
    repo: string,
    token: string,
    base: string,
    count: number,
  ): Promise<string[]>
  createCheckRun(repo: string, token: string, check: CheckRun): Promise<void>
  /**
   * Opens a pull request from `head` into `base`, or into the default branch when `base` is not given,
   * or returns the one already open for it: into `base` only, when it is given.
   */
  openPullRequest(
    repo: string,
    token: string,
    pull: { head: string; base?: string; title: string; body: string; draft?: boolean },
  ): Promise<OpenedPullRequest>
  /**
   * Creates a release and the tag it points at. A tag that already has a release is not an error:
   * the existing release comes back, so a repeated call delivers once.
   */
  createRelease(repo: string, token: string, release: ReleaseInput): Promise<CreatedRelease>
  /**
   * Every tag whose name starts with `v`, where the factory's own versions are. Not the latest release: in
   * a repository that publishes with changesets that is a package's tag (`@getloopscale/ui@1.13.0`).
   */
  versionTags(repo: string, token: string): Promise<string[]>
  /**
   * The files `head` changes since its merge base with `base`, each with its status. A change too large for
   * GitHub to list whole is an error, never a partial list.
   */
  changedFiles(repo: string, token: string, base: string, head: string): Promise<ChangedFile[]>
  /**
   * What `head` changes since its merge base with `base`, each file with its patch when GitHub shows one (#2041).
   * A comparison at GitHub's file limit comes back `truncated`, never as if it were whole.
   */
  comparedChange(repo: string, token: string, base: string, head: string): Promise<ComparedChange>
  /**
   * The files a pull request changes since its merge base, each with its patch, at most
   * `MAX_PULL_REQUEST_FILES`. A longer pull request comes back `truncated`, never as if it were whole.
   */
  pullRequestFiles(repo: string, token: string, number: number): Promise<PullRequestFiles>
  /** The path of every file on a branch. */
  filePaths(
    repo: string,
    token: string,
    ref: string,
    inspect?: (path: string, mode: string, size: number) => void,
  ): Promise<string[]>
  /** What a file holds on a branch, or undefined when it is not there. */
  readFile(repo: string, token: string, path: string, ref: string): Promise<string | undefined>
  /** The names in a directory at a ref, or undefined when there is no such directory there. */
  listDirectory(
    repo: string,
    token: string,
    path: string,
    ref: string,
  ): Promise<string[] | undefined>
  /** The full releases (no pre-releases, no drafts) published at or after `since`, newest first. */
  releasesSince(repo: string, token: string, since: Date): Promise<PublishedRelease[]>
  /** The workflow runs the push of the tag `tag` started, as GitHub lists them (the latest attempt of each). */
  workflowRunsOnTag(repo: string, token: string, tag: string): Promise<TagWorkflowRun[]>
  /** Whether `ancestor` is in the history of `descendant`. */
  contains(repo: string, token: string, descendant: string, ancestor: string): Promise<boolean>
  /** The pull request opened from `head`, into `base` when it is given, open or not, if there is one. */
  findPullRequest(
    repo: string,
    token: string,
    head: string,
    base?: string,
  ): Promise<PullRequestState | undefined>
  /** The open pull requests from the branch `head` of the repository's owner into `base`. */
  openPullRequestsBetween(
    repo: string,
    token: string,
    head: string,
    base: string,
  ): Promise<OpenPullRequest[]>
  /** The open pull requests into `base`, with their titles. */
  openPullRequestsInto(repo: string, token: string, base: string): Promise<TitledPullRequest[]>
  /** Merges a pull request only if its head is still `sha`. Returns the merge commit. */
  mergePullRequest(
    repo: string,
    token: string,
    number: number,
    sha: string,
    merge: PullRequestMerge,
  ): Promise<{ sha: string }>
  /**
   * The status checks a branch requires before anything merges into it, from its branch protection and
   * its rulesets, each named once. Empty when it requires none.
   */
  requiredChecks(repo: string, token: string, branch: string): Promise<string[]>
  /**
   * The merge queue the rulesets of `branch` require, or undefined when they require none. Only rulesets are
   * read: GitHub configures a merge queue through a ruleset.
   */
  mergeQueue(repo: string, token: string, branch: string): Promise<MergeQueue | undefined>
  readPullRequest(repo: string, token: string, number: number): Promise<PullRequestDetail>
  /**
   * Whether the pull request is in its base's merge queue (GraphQL `isInMergeQueue`). A push to its branch takes
   * it out of the queue, throwing away its place and the merge group's checks. Throws when GitHub does not say.
   */
  pullRequestInMergeQueue(repo: string, token: string, number: number): Promise<boolean>
  /**
   * Posts one review on a pull request, pinned to the commit `sha` it read, and returns its id. The event is
   * always `COMMENT`: the factory never approves in GitHub's sense and never blocks a merge by requesting changes.
   */
  postPullRequestReview(
    repo: string,
    token: string,
    number: number,
    input: { sha: string; body: string },
  ): Promise<string>
  /** The commits a review by `author` whose text holds `marker` was posted for on a pull request: anyone can write the marker, so only the App's own reviews count. */
  reviewedCommits(
    repo: string,
    token: string,
    number: number,
    marker: string,
    author: string,
  ): Promise<string[]>
  /**
   * Has GitHub merge the pull request (a merge commit) once the base's required checks pass, and only if
   * its head is still `sha`. Throws `AutoMergeRefused` when GitHub will not.
   */
  enableAutoMerge(repo: string, token: string, number: number, sha: string): Promise<void>
  /** Takes a draft pull request out of draft and gives it `title`. Throws when GitHub will not. */
  markReadyForReview(repo: string, token: string, number: number, title: string): Promise<void>
  /** Makes an open pull request a draft again, so nothing merges it. Throws when GitHub will not. */
  convertToDraft(repo: string, token: string, number: number): Promise<void>
  disableAutoMerge(repo: string, token: string, number: number): Promise<void>
  /** Reopens a closed pull request; GitHub then moves its head to the branch's. Throws when GitHub will not. */
  reopenPullRequest(repo: string, token: string, number: number): Promise<void>
  /** Closes an open pull request, unmerged; a pending auto-merge goes with it. Throws when GitHub will not. */
  closePullRequest(repo: string, token: string, number: number): Promise<void>
  /** Every check run and commit status on a commit, with what each said. */
  checkReports(repo: string, token: string, sha: string): Promise<CheckReport[]>
  /** The check runs and commit statuses a commit has so far. */
  commitChecks(repo: string, token: string, sha: string): Promise<CommitChecks>
  /** The first parent of a commit, or null when it has none. Throws when GitHub will not say. */
  firstParent(repo: string, token: string, sha: string): Promise<string | null>
  /** The commit a ref (a tag, annotated or not, a branch or a commit) points at. Throws when GitHub will not say. */
  commitOf(repo: string, token: string, ref: string): Promise<string>
  /**
   * Opens a pull request that reverts a merged one. It only opens it: nothing here merges it.
   */
  revertPullRequest(
    repo: string,
    token: string,
    number: number,
    revert: { title: string; body: string },
  ): Promise<PullRequest>
  /** The repository's default branch: the one a release lands on. */
  defaultBranch(repo: string, token: string): Promise<string>
  /** The commit a branch points at, or undefined when the branch does not exist. */
  branchHead(repo: string, token: string, branch: string): Promise<string | undefined>
  /**
   * How far the branch `head` is ahead of `base`, with its head and when that was committed; undefined when
   * `head` does not exist.
   */
  branchAhead(
    repo: string,
    token: string,
    base: string,
    head: string,
  ): Promise<BranchAhead | undefined>
  /** Creates a branch at a commit. */
  createBranch(repo: string, token: string, branch: string, sha: string): Promise<void>
  /**
   * Makes one commit on top of `parent` that writes `files` (the rest of the tree as `parent` has it), and returns
   * it. It moves no branch: `createBranch` points one at it.
   */
  createCommit(repo: string, token: string, commit: NewCommit): Promise<string>
  /**
   * Merges `head` (a branch or a commit) into the branch `base`, on GitHub. `sha` is where `base` is
   * afterwards, and `changed` is false when `base` already had everything in `head`. A conflict, or a
   * branch GitHub does not let the App write to, is an error.
   */
  mergeBranch(
    repo: string,
    token: string,
    base: string,
    head: string,
  ): Promise<{ sha: string; changed: boolean }>
  /** Deletes a branch, which also closes a pull request that was open from it. A missing branch is fine. */
  deleteBranch(repo: string, token: string, branch: string): Promise<void>
  /** Posts a comment and returns its id. */
  commentOnIssue(repo: string, token: string, issueNumber: number, body: string): Promise<string>
  /** Closes an issue as completed: what it asked for is in the code. */
  closeIssue(repo: string, token: string, issueNumber: number): Promise<void>
  /** Effective repository permission, including access inherited through an organization. */
  collaboratorPermission(repo: string, token: string, login: string): Promise<string>
  /** The comments on an issue made since a time, oldest first. */
  listIssueComments(
    repo: string,
    token: string,
    issueNumber: number,
    since: Date,
  ): Promise<IssueComment[]>
  /**
   * The comments on every issue of a repository updated since a time, oldest first, each with its issue's number:
   * one call per page for all of a repository's open questions (#1926). `complete` is false when the list ran past
   * the pages it may read, so the newest comments may be missing.
   */
  listRepositoryIssueComments(
    repo: string,
    token: string,
    since: Date,
  ): Promise<{ comments: RepositoryIssueComment[]; complete: boolean }>
}

/** A comment of a repository-wide listing: the issue it was written on is part of it. */
export type RepositoryIssueComment = IssueComment & { issueNumber: number }

/**
 * How a pull request is merged. A squash names its own commit: left to GitHub, its message lists every
 * commit author as `Co-authored-by`, the factory's bot included, even when the bot is the only author
 * (observed on 2026-11-09, #13). `title` is the pull request's, and the commit is named as GitHub would
 * name it, with ` (#<number>)` after it and no body.
 */
export type PullRequestMerge =
  | { readonly method: 'merge' }
  | { readonly method: 'squash'; readonly title: string }
  /** Each commit lands on the base with its own author, as a repository that keeps the merge wants (#1611). */
  | { readonly method: 'rebase' }

function mergeFields(number: number, merge: PullRequestMerge): Record<string, string> {
  if (merge.method === 'merge') return { merge_method: 'merge' }
  if (merge.method === 'rebase') return { merge_method: 'rebase' }
  return { merge_method: 'squash', commit_title: `${merge.title} (#${number})`, commit_message: '' }
}

/** Runs on the factory host with an installation token, never in the sandbox. */
/** A read that GitHub answers with a 5xx is asked again this many times, with a pause. Writes never are. */

/** How many times a merge is asked for when another merge moved the base a moment before. */
const MERGE_ATTEMPTS = 4
const MERGE_RETRY_MS = 3_000

/**
 * GitHub refused the merge because another one moved the base between the request and the merge. Nothing
 * was merged, so asking again is safe. A 5xx is not asked again: the merge may have happened.
 */
const BASE_MOVED = /base branch was modified/i

/** Conclusions GitHub counts as passing for a required check. */
const PASSING = new Set(['success', 'neutral', 'skipped'])

const runState = (status: string, conclusion: string | null): CheckReport['state'] => {
  if (status !== 'completed' || conclusion === null) return 'pending'
  return PASSING.has(conclusion) ? 'success' : 'failure'
}

const statusState = (state: string): CheckReport['state'] => {
  if (state === 'success') return 'success'
  return state === 'pending' ? 'pending' : 'failure'
}

type GraphqlAnswer<T> = { data?: T; errors?: { message: string }[] }

const pullRequestFile = (f: {
  filename: string
  status: string
  previous_filename?: string
  additions: number
  deletions: number
  patch?: string
}): PullRequestFile => ({
  path: f.filename,
  status: f.status,
  ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
  additions: f.additions,
  deletions: f.deletions,
  ...(f.patch === undefined ? {} : { patch: f.patch }),
})

/** A pull request as GitHub lists it, with what says where it goes and where it comes from. */
type ListedPull = {
  number: number
  html_url: string
  draft?: boolean
  title?: string
  base?: { ref: string }
  head?: { repo?: { full_name: string } | null }
}

/** The query of a lookup of the pull requests from a branch of the repository's owner, into `base` when given. */
const pullsQuery = (repo: string, state: 'open' | 'all', head: string, base?: string) =>
  `state=${state}&head=${repo.split('/')[0]}:${encodeURIComponent(head)}` +
  (base === undefined ? '' : `&base=${encodeURIComponent(base)}`)

/** The base and head repository of a listed pull request; a deleted fork has no head repository. */
const identity = (pull: ListedPull) => ({
  baseRef: pull.base?.ref ?? '',
  headRepo: pull.head?.repo?.full_name,
})

/**
 * The most files GitHub's compare lists for one comparison, all of them on the first page whatever `per_page`
 * says: a later page lists commits and no file (#821).
 */
const MAX_COMPARE_FILES = 300

export function createGithubApi(
  plainFetch: FetchLike = (url, init) => fetch(url, init),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  // Every text it publishes passes the trust layer's guard first (#1956); the identity with the trust layer off.
  guard: OutputGuard = guardOutput,
): GithubApi {
  // Every call goes through the rate gate: counted, its budget recorded, a refusal for the limit typed.
  const fetchImpl = gated(plainFetch)
  const call = async (repo: string, token: string, path: string, init: RequestInit = {}) => {
    const isRead = (init.method ?? 'GET') === 'GET'
    return retryRead(
      () =>
        fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
          ...init,
          headers: {
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            authorization: `Bearer ${token}`,
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            ...(init.headers as Record<string, string> | undefined),
          },
        }),
      wait,
      isRead,
    )
  }

  async function ensure(response: Response, action: string, status: number[]) {
    if (!status.includes(response.status)) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`GitHub answered ${response.status} ${action}: ${detail}`)
    }
    return response
  }

  const paged = (path: string, page: number) =>
    `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`

  /**
   * Every page of a list of check reports (check runs, commit statuses), read up to its `total_count`: a report
   * left on a later page would make the evidence look complete when it is not. With no `total_count`, a page
   * shorter than 100 is the last. A list past `MAX_CHECK_PAGES`, or one that ends before its total, throws.
   */
  async function reportPages<T>(
    repo: string,
    token: string,
    path: string,
    what: string,
    take: (body: any) => T[],
  ) {
    const items: T[] = []
    for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
      const response = await ensure(await call(repo, token, paged(path, page)), what, [200])
      const body = await response.json()
      const got = take(body)
      items.push(...got)
      const total: number | undefined = body.total_count
      if (total === undefined ? got.length < 100 : items.length >= total) return { items, body }
      if (got.length === 0)
        throw new Error(
          `${what}: GitHub listed ${items.length} of ${total} reports, not all of them read`,
        )
    }
    throw new Error(`${what}: more than ${MAX_CHECK_PAGES * 100} reports, not all of them read`)
  }

  /**
   * Every page of a list GitHub answers as a plain array, until a page shorter than 100. With `key`, a page
   * that adds nothing new also ends it, for an endpoint that may answer every page with the whole list.
   * A list past `MAX_LIST_PAGES` throws rather than be read as complete.
   */
  async function listPages<T>(
    repo: string,
    token: string,
    path: string,
    what: string,
    key?: (item: T) => string,
  ) {
    const items: T[] = []
    const seen = new Set<string>()
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const response = await ensure(await call(repo, token, paged(path, page)), what, [200])
      const got = (await response.json()) as T[]
      const fresh = key ? got.filter((item) => !seen.has(key(item))) : got
      for (const item of fresh) if (key) seen.add(key(item))
      items.push(...fresh)
      if (got.length < 100 || fresh.length === 0) return items
    }
    throw new Error(`${what}: more than ${MAX_LIST_PAGES * 100} entries, not all of them read`)
  }

  /** Runs a GraphQL mutation on a pull request, by its node id. Returns the answer and what went wrong. */
  async function onPullRequest<T>(
    repo: string,
    token: string,
    number: number,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<{ data?: T; why?: string }> {
    const pull = (await (
      await ensure(await call(repo, token, `/pulls/${number}`), `reading ${repo}#${number}`, [200])
    ).json()) as { node_id: string }
    const response = await fetchImpl('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query, variables: { id: pull.node_id, ...variables } }),
    })
    if (response.status >= 500) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(
        `GitHub answered ${response.status} changing ${repo}#${number} through GraphQL: ${detail}`,
      )
    }
    const result = (await response.json().catch(() => ({}))) as GraphqlAnswer<T>
    if (result.errors?.length) return { why: result.errors.map((e) => e.message).join('; ') }
    if (!response.ok || !result.data) return { why: `HTTP ${response.status}` }
    return { data: result.data }
  }

  async function branchHead(repo: string, token: string, branch: string) {
    const response = await call(
      repo,
      token,
      `/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`,
    )
    if (response.status === 404) return undefined
    const body = (await (
      await ensure(response, `reading the branch ${branch} of ${repo}`, [200])
    ).json()) as { object: { sha: string } }
    return body.object.sha
  }

  return {
    async createCheckRun(repo, token, check) {
      await ensure(
        await call(repo, token, '/check-runs', {
          method: 'POST',
          body: JSON.stringify({
            name: check.name,
            head_sha: check.headSha,
            status: 'completed',
            conclusion: check.conclusion,
            output: { title: check.title, summary: check.summary },
          }),
        }),
        `creating the check run on ${repo}`,
        [201],
      )
    },

    async openPullRequest(repo, token, pull) {
      const open = (await (
        await ensure(
          await call(repo, token, `/pulls?${pullsQuery(repo, 'open', pull.head, pull.base)}`),
          `listing pull requests of ${repo}`,
          [200],
        )
      ).json()) as ListedPull[]
      const found = open.find((p) => pull.base === undefined || p.base?.ref === pull.base)
      if (found) {
        const { number, html_url: url, draft, title } = found
        return { number, url, draft, title, ...identity(found) }
      }

      const base =
        pull.base ??
        (
          (await (await ensure(await call(repo, token, ''), `reading ${repo}`, [200])).json()) as {
            default_branch: string
          }
        ).default_branch
      const title = await guard(pull.title)
      const body = await guard(pull.body)
      const created = (await (
        await ensure(
          await call(repo, token, '/pulls', {
            method: 'POST',
            body: JSON.stringify({
              head: pull.head,
              base,
              title,
              body,
              draft: pull.draft ?? false,
            }),
          }),
          `opening a pull request on ${repo}`,
          [201],
        )
      ).json()) as { number: number; html_url: string }
      return { number: created.number, url: created.html_url, baseRef: base, headRepo: repo }
    },

    async createRelease(repo, token, release) {
      const name = await guard(release.name)
      const notes = await guard(release.body)
      const response = await call(repo, token, '/releases', {
        method: 'POST',
        body: JSON.stringify({
          tag_name: release.tag,
          target_commitish: release.sha,
          name,
          body: notes,
          prerelease: release.prerelease,
          draft: false,
          make_latest: release.prerelease ? 'false' : 'true',
        }),
      })
      if (response.status === 422) {
        const existing = await call(
          repo,
          token,
          `/releases/tags/${encodeURIComponent(release.tag)}`,
        )
        if (existing.ok) {
          const found = (await existing.json()) as {
            id: number
            tag_name: string
            html_url: string
          }
          return { id: found.id, tag: found.tag_name, url: found.html_url }
        }
      }
      const made = (await (
        await ensure(response, `creating release ${release.tag} on ${repo}`, [201])
      ).json()) as { id: number; tag_name: string; html_url: string }
      return { id: made.id, tag: made.tag_name, url: made.html_url }
    },

    async versionTags(repo, token) {
      // Whether this endpoint pages is not documented; reading by ref copes with either answer.
      const refs = await listPages<{ ref: string }>(
        repo,
        token,
        '/git/matching-refs/tags/v',
        `listing the version tags of ${repo}`,
        (r) => r.ref,
      )
      return refs.map((r) => r.ref.slice('refs/tags/'.length))
    },

    async changedFiles(repo, token, base, head) {
      const body = (await (
        await ensure(
          await call(repo, token, `/compare/${base}...${head}?per_page=100&page=1`),
          `comparing ${base} with ${head} on ${repo}`,
          [200],
        )
      ).json()) as { files?: { filename: string; status: string; previous_filename?: string }[] }
      const listed = body.files ?? []
      if (listed.length >= MAX_COMPARE_FILES) {
        throw new Error(
          `${base}...${head} on ${repo} changes ${MAX_COMPARE_FILES} files or more, the most GitHub lists, so what it changes cannot be told`,
        )
      }
      return listed.map((f) => ({
        path: f.filename,
        status: f.status,
        ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
      }))
    },

    async comparedChange(repo, token, base, head) {
      const body = (await (
        await ensure(
          await call(repo, token, `/compare/${base}...${head}?per_page=100&page=1`),
          `comparing ${base} with ${head} on ${repo}`,
          [200],
        )
      ).json()) as {
        files?: { filename: string; status: string; previous_filename?: string; patch?: string }[]
      }
      const listed = body.files ?? []
      return {
        files: listed.map((f) => ({
          path: f.filename,
          status: f.status,
          ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
          ...(typeof f.patch === 'string' ? { patch: f.patch } : {}),
        })),
        truncated: listed.length >= MAX_COMPARE_FILES,
      }
    },

    async pullRequestFiles(repo, token, number) {
      const files: PullRequestFile[] = []
      for (let page = 1; ; page += 1) {
        const listed = (await (
          await ensure(
            await call(repo, token, `/pulls/${number}/files?per_page=100&page=${page}`),
            `listing the files of ${repo}#${number}`,
            [200],
          )
        ).json()) as {
          filename: string
          status: string
          previous_filename?: string
          additions: number
          deletions: number
          patch?: string
        }[]
        if (files.length + listed.length > MAX_PULL_REQUEST_FILES) {
          files.push(...listed.slice(0, MAX_PULL_REQUEST_FILES - files.length).map(pullRequestFile))
          return { files, truncated: true }
        }
        files.push(...listed.map(pullRequestFile))
        if (listed.length < 100) return { files, truncated: false }
      }
    },

    async filePaths(repo, token, ref, inspect) {
      const body = (await (
        await ensure(
          await call(repo, token, `/git/trees/${encodeURIComponent(ref)}?recursive=1`),
          `listing the files of ${ref} on ${repo}`,
          [200],
        )
      ).json()) as {
        truncated: boolean
        tree: { path: string; type: string; mode: string; size?: number }[]
      }
      if (body.truncated) {
        throw new Error(`GitHub truncated the listing of ${ref} on ${repo}: it has too many files`)
      }
      if (inspect)
        for (const entry of body.tree)
          if (entry.type !== 'tree') inspect(entry.path, entry.mode, entry.size ?? 0)
      return body.tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path)
    },

    async readFile(repo, token, path, ref) {
      const response = await call(
        repo,
        token,
        `/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
        { headers: { accept: 'application/vnd.github.raw+json' } },
      )
      if (response.status === 404) return undefined
      return (await ensure(response, `reading ${path} at ${ref} on ${repo}`, [200])).text()
    },

    async findPullRequest(repo, token, head, base) {
      const found = (await (
        await ensure(
          await call(repo, token, `/pulls?${pullsQuery(repo, 'all', head, base)}`),
          `listing pull requests of ${repo}`,
          [200],
        )
      ).json()) as (ListedPull & {
        head: { sha: string }
        draft: boolean
        state: 'open' | 'closed'
        merged_at: string | null
      })[]
      const pr = found.find((p) => base === undefined || p.base?.ref === base)
      return pr
        ? {
            number: pr.number,
            url: pr.html_url,
            headSha: pr.head.sha,
            draft: pr.draft,
            state: pr.state,
            merged: pr.merged_at !== null,
            mergedAt: pr.merged_at ? new Date(pr.merged_at) : undefined,
            ...identity(pr),
          }
        : undefined
    },

    async openPullRequestsInto(repo, token, base) {
      const found = await listPages<{
        number: number
        html_url: string
        title: string
        draft: boolean
        head: { sha: string; ref: string; repo: { full_name: string } | null }
        base: { ref: string }
      }>(
        repo,
        token,
        `/pulls?state=open&base=${encodeURIComponent(base)}`,
        `listing the open pull requests of ${repo} into ${base}`,
        (pr) => String(pr.number),
      )
      return found.map((pr) => ({
        number: pr.number,
        url: pr.html_url,
        title: pr.title,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        headRepo: pr.head.repo?.full_name,
        baseRef: pr.base.ref,
        draft: pr.draft,
      }))
    },

    async openPullRequestsBetween(repo, token, head, base) {
      const owner = repo.split('/')[0]
      const query = `state=open&head=${owner}:${encodeURIComponent(head)}&base=${encodeURIComponent(base)}&per_page=100`
      const found = (await (
        await ensure(
          await call(repo, token, `/pulls?${query}`),
          `listing the pull requests of ${repo} from ${head} into ${base}`,
          [200],
        )
      ).json()) as {
        number: number
        html_url: string
        draft: boolean
        head: { sha: string; ref: string; repo: { full_name: string } | null }
        base: { ref: string }
      }[]
      return found.map((pr) => ({
        number: pr.number,
        url: pr.html_url,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        headRepo: pr.head.repo?.full_name,
        baseRef: pr.base.ref,
        draft: pr.draft,
      }))
    },

    async listDirectory(repo, token, path, ref) {
      const response = await call(
        repo,
        token,
        `/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
      )
      if (response.status === 404) return undefined
      const body = (await (
        await ensure(response, `listing ${path} at ${ref} on ${repo}`, [200])
      ).json()) as { name: string }[] | { type: string }
      if (!Array.isArray(body)) {
        throw new Error(`${path} at ${ref} on ${repo} is not a directory`)
      }
      return body.map((entry) => entry.name)
    },

    async releasesSince(repo, token, since) {
      const releases = await listPages<{
        tag_name: string
        html_url: string
        prerelease: boolean
        draft: boolean
        published_at: string | null
      }>(repo, token, '/releases', `listing the releases of ${repo}`)
      return releases
        .filter((r) => !r.prerelease && !r.draft && r.published_at !== null)
        .map((r) => ({ tag: r.tag_name, url: r.html_url, publishedAt: new Date(r.published_at!) }))
        .filter((r) => r.publishedAt.getTime() >= since.getTime())
    },

    async workflowRunsOnTag(repo, token, tag) {
      const body = (await (
        await ensure(
          await call(
            repo,
            token,
            `/actions/runs?event=push&head_branch=${encodeURIComponent(tag)}&per_page=100`,
          ),
          `listing the workflow runs of ${tag} on ${repo}`,
          [200],
        )
      ).json()) as {
        workflow_runs: {
          name: string | null
          status: string | null
          conclusion: string | null
          head_sha: string
          html_url: string
        }[]
      }
      return body.workflow_runs.map((r) => ({
        name: r.name ?? 'workflow',
        status: r.status ?? 'queued',
        conclusion: r.conclusion,
        headSha: r.head_sha,
        url: r.html_url,
      }))
    },

    async contains(repo, token, descendant, ancestor) {
      const body = (await (
        await ensure(
          await call(repo, token, `/compare/${ancestor}...${descendant}`),
          `comparing ${ancestor.slice(0, 7)} with ${descendant.slice(0, 7)} on ${repo}`,
          [200],
        )
      ).json()) as { status: string }
      return body.status === 'ahead' || body.status === 'identical'
    },

    async repositorySettings(repo, token) {
      const body = (await (
        await ensure(await call(repo, token, ''), `reading ${repo}`, [200])
      ).json()) as {
        has_issues: boolean
        default_branch: string
        allow_auto_merge?: boolean
        allow_merge_commit?: boolean
      }
      return {
        hasIssues: body.has_issues,
        defaultBranch: body.default_branch,
        allowAutoMerge: body.allow_auto_merge,
        allowMergeCommit: body.allow_merge_commit,
      }
    },

    async labelExists(repo, token, name) {
      const response = await call(repo, token, `/labels/${encodeURIComponent(name)}`)
      if (response.status === 404) return false
      await ensure(response, `reading the label ${name} of ${repo}`, [200])
      return true
    },

    async recentCommits(repo, token, branch, count) {
      const commits = (await (
        await ensure(
          await call(repo, token, `/commits?sha=${encodeURIComponent(branch)}&per_page=${count}`),
          `listing the commits of ${branch} on ${repo}`,
          [200],
        )
      ).json()) as { sha: string }[]
      return commits.map((commit) => commit.sha)
    },

    async recentPullRequestHeads(repo, token, base, count) {
      const pulls = (await (
        await ensure(
          await call(
            repo,
            token,
            `/pulls?state=all&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=${count}`,
          ),
          `listing the pull requests into ${base} on ${repo}`,
          [200],
        )
      ).json()) as { head: { sha: string } }[]
      return pulls.map((pull) => pull.head.sha)
    },

    async defaultBranch(repo, token) {
      const body = (await (
        await ensure(await call(repo, token, ''), `reading ${repo}`, [200])
      ).json()) as { default_branch: string }
      return body.default_branch
    },

    branchHead,

    async branchAhead(repo, token, base, head) {
      const sha = await branchHead(repo, token, head)
      if (sha === undefined) return undefined
      const compared = (await (
        await ensure(
          await call(repo, token, `/compare/${base}...${sha}`),
          `comparing ${head} with ${base} on ${repo}`,
          [200],
        )
      ).json()) as { ahead_by: number }
      const commit = (await (
        await ensure(
          await call(repo, token, `/commits/${sha}`),
          `reading the commit ${sha.slice(0, 7)} of ${repo}`,
          [200],
        )
      ).json()) as { commit: { committer: { date: string } } }
      return {
        sha,
        aheadBy: compared.ahead_by,
        committedAt: new Date(commit.commit.committer.date),
      }
    },

    async createBranch(repo, token, branch, sha) {
      await ensure(
        await call(repo, token, '/git/refs', {
          method: 'POST',
          body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
        }),
        `creating the branch ${branch} of ${repo}`,
        [201],
      )
    },

    async createCommit(repo, token, commit) {
      const parent = (await (
        await ensure(
          await call(repo, token, `/git/commits/${commit.parent}`),
          `reading the commit ${commit.parent} of ${repo}`,
          [200],
        )
      ).json()) as { tree: { sha: string } }
      const tree = (await (
        await ensure(
          await call(repo, token, '/git/trees', {
            method: 'POST',
            body: JSON.stringify({
              base_tree: parent.tree.sha,
              tree: commit.files.map((file) => ({
                path: file.path,
                mode: '100644',
                type: 'blob',
                content: file.content,
              })),
            }),
          }),
          `writing a tree on ${repo}`,
          [201],
        )
      ).json()) as { sha: string }
      const made = (await (
        await ensure(
          await call(repo, token, '/git/commits', {
            method: 'POST',
            body: JSON.stringify({
              message: commit.message,
              tree: tree.sha,
              parents: [commit.parent],
            }),
          }),
          `writing a commit on ${repo}`,
          [201],
        )
      ).json()) as { sha: string }
      return made.sha
    },

    async mergeBranch(repo, token, base, head) {
      const response = await ensure(
        await call(repo, token, '/merges', {
          method: 'POST',
          body: JSON.stringify({
            base,
            head,
            commit_message: `Merge ${head.slice(0, 40)} into ${base}`,
          }),
        }),
        `merging ${head.slice(0, 40)} into ${base} on ${repo}`,
        [201, 204],
      )
      if (response.status === 201) {
        const body = (await response.json()) as { sha: string }
        return { sha: body.sha, changed: true }
      }
      const sha = await this.branchHead(repo, token, base)
      if (!sha) throw new Error(`the branch ${base} of ${repo} disappeared while merging into it`)
      return { sha, changed: false }
    },

    async mergePullRequest(repo, token, number, sha, merge) {
      const body = JSON.stringify({ sha, ...mergeFields(number, merge) })
      for (let attempt = 1; ; attempt += 1) {
        const response = await call(repo, token, `/pulls/${number}/merge`, { method: 'PUT', body })
        if (response.status === 405 && attempt < MERGE_ATTEMPTS) {
          const message = await response
            .clone()
            .text()
            .catch(() => '')
          if (BASE_MOVED.test(message)) {
            await wait(MERGE_RETRY_MS * attempt)
            continue
          }
        }
        const merged = (await (
          await ensure(response, `merging ${repo}#${number}`, [200])
        ).json()) as { sha: string }
        return { sha: merged.sha }
      }
    },

    async commitOf(repo, token, ref) {
      // The commit endpoint peels an annotated tag to its commit, where `git/ref` would answer the tag object.
      const commit = (await (
        await ensure(
          await call(repo, token, `/commits/${encodeURIComponent(ref)}`),
          `reading the commit of ${ref} on ${repo}`,
          [200],
        )
      ).json()) as { sha?: string }
      if (!commit.sha) throw new Error(`GitHub named no commit for ${ref} on ${repo}`)
      return commit.sha
    },

    async firstParent(repo, token, sha) {
      const commit = (await (
        await ensure(
          await call(repo, token, `/commits/${sha}`),
          `reading the commit ${sha.slice(0, 7)} of ${repo}`,
          [200],
        )
      ).json()) as { parents?: { sha: string }[] }
      return commit.parents?.[0]?.sha ?? null
    },

    async commitChecks(repo, token, sha) {
      const runs = await reportPages<{
        name: string
        status: string
        conclusion: string | null
        html_url?: string | null
        app?: { slug?: string } | null
        check_suite?: { id?: number } | null
      }>(
        repo,
        token,
        `/commits/${sha}/check-runs`,
        `reading the check runs of ${sha.slice(0, 7)} on ${repo}`,
        (b) => b.check_runs ?? [],
      )
      const combined = await reportPages<{ context: string; state: string }>(
        repo,
        token,
        `/commits/${sha}/status`,
        `reading the statuses of ${sha.slice(0, 7)} on ${repo}`,
        (b) => b.statuses ?? [],
      )
      const state = combined.body.state as 'success' | 'failure' | 'error' | 'pending'
      // A Dependabot update job is attached to the default branch's head but is no check of the commit.
      // Only a failed run of GitHub Actions is looked up, so a green commit costs no extra call.
      const isDependabotUpdate = async (r: (typeof runs.items)[number]) => {
        const suite = r.check_suite?.id
        if (
          r.status !== 'completed' ||
          r.conclusion === null ||
          !BROKEN_CONCLUSIONS.has(r.conclusion) ||
          r.app?.slug !== 'github-actions' ||
          suite === undefined
        )
          return false
        const found = await ensure(
          await call(repo, token, `/actions/runs?check_suite_id=${suite}`),
          `reading the workflow run of the check ${r.name} on ${repo}`,
          [200],
        )
        const body = (await found.json()) as { workflow_runs?: { path?: string }[] }
        return (body.workflow_runs ?? []).some((w) => w.path?.startsWith('dynamic/dependabot/'))
      }
      const kept: typeof runs.items = []
      for (const r of runs.items) if (!(await isDependabotUpdate(r))) kept.push(r)
      return {
        checkRuns: kept.map((r) => ({
          name: r.name,
          status: r.status,
          conclusion: r.conclusion,
          ...(r.html_url ? { url: r.html_url } : {}),
        })),
        statuses: combined.body.total_count === 0 ? ('none' as const) : state,
        statusContexts: combined.items.map((s) => ({ context: s.context, state: s.state })),
      }
    },

    async revertPullRequest(repo, token, number, revert) {
      const title = await guard(revert.title)
      const body = await guard(revert.body)
      const answer = await onPullRequest<{
        revertPullRequest?: { revertPullRequest?: { number: number; url: string } }
      }>(
        repo,
        token,
        number,
        'mutation($id: ID!, $title: String, $body: String) { revertPullRequest(input: { pullRequestId: $id, title: $title, body: $body }) { revertPullRequest { number url } } }',
        { title, body },
      )
      const made = answer.data?.revertPullRequest?.revertPullRequest
      if (!made) {
        throw new Error(
          `GitHub would not open a revert of ${repo}#${number}: ${answer.why ?? 'no pull request came back'}`,
        )
      }
      return { number: made.number, url: made.url }
    },

    async requiredChecks(repo, token, branch) {
      const path = branch.split('/').map(encodeURIComponent).join('/')
      const protection = (await (
        await ensure(
          await call(repo, token, `/branches/${path}`),
          `reading the branch ${branch} of ${repo}`,
          [200],
        )
      ).json()) as {
        protection?: {
          required_status_checks?: { contexts?: string[]; checks?: { context: string }[] }
        }
      }
      const rules = await call(repo, token, `/rules/branches/${path}`)
      const ruleset =
        rules.status === 404
          ? []
          : ((await (
              await ensure(rules, `reading the rules of the branch ${branch} of ${repo}`, [200])
            ).json()) as {
              type: string
              parameters?: { required_status_checks?: { context: string }[] }
            }[])
      const required = protection.protection?.required_status_checks
      return [
        ...new Set([
          ...(required?.contexts ?? []),
          ...(required?.checks ?? []).map((c) => c.context),
          ...ruleset
            .filter((rule) => rule.type === 'required_status_checks')
            .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
            .map((c) => c.context),
        ]),
      ]
    },

    async mergeQueue(repo, token, branch) {
      const path = branch.split('/').map(encodeURIComponent).join('/')
      const rules = await call(repo, token, `/rules/branches/${path}`)
      if (rules.status === 404) return undefined
      const list = (await (
        await ensure(rules, `reading the rules of the branch ${branch} of ${repo}`, [200])
      ).json()) as { type: string; parameters?: { merge_method?: string } }[]
      const queue = list.find((rule) => rule.type === 'merge_queue')
      return queue ? { mergeMethod: queue.parameters?.merge_method ?? 'MERGE' } : undefined
    },

    async readPullRequest(repo, token, number) {
      const pr = (await (
        await ensure(
          await call(repo, token, `/pulls/${number}`),
          `reading ${repo}#${number}`,
          [200],
        )
      ).json()) as {
        number: number
        html_url: string
        state: 'open' | 'closed'
        merged: boolean
        merge_commit_sha: string | null
        merged_at?: string | null
        base?: { ref: string }
        head: { sha: string }
        auto_merge: object | null
        mergeable_state: string
        draft?: boolean
        merged_by?: { login: string; id: number; type: string } | null
      }
      return {
        number: pr.number,
        url: pr.html_url,
        state: pr.state,
        merged: pr.merged,
        // An open pull request's merge_commit_sha is GitHub's test merge, not anything on the base.
        mergeCommitSha: pr.merged ? (pr.merge_commit_sha ?? undefined) : undefined,
        mergedAt: pr.merged_at ? new Date(pr.merged_at) : undefined,
        headSha: pr.head.sha,
        baseRef: pr.base?.ref,
        autoMerge: pr.auto_merge !== null,
        mergeableState: pr.mergeable_state,
        draft: pr.draft ?? false,
        ...(pr.merged && pr.merged_by
          ? {
              mergedBy: {
                login: pr.merged_by.login,
                id: pr.merged_by.id,
                type: pr.merged_by.type,
              },
            }
          : {}),
      }
    },

    // GraphQL only: the REST API does not say whether a pull request is in a merge queue.
    async pullRequestInMergeQueue(repo, token, number) {
      const answer = await onPullRequest<{ node?: { isInMergeQueue?: boolean } | null }>(
        repo,
        token,
        number,
        'query($id: ID!) { node(id: $id) { ... on PullRequest { isInMergeQueue } } }',
      )
      const queued = answer.data?.node?.isInMergeQueue
      if (answer.why || typeof queued !== 'boolean') {
        throw new Error(
          `GitHub did not say whether ${repo}#${number} is in the merge queue: ${answer.why ?? 'no answer'}`,
        )
      }
      return queued
    },

    async enableAutoMerge(repo, token, number, sha) {
      const answer = await onPullRequest(
        repo,
        token,
        number,
        'mutation($id: ID!, $sha: GitObjectID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: MERGE, expectedHeadOid: $sha }) { pullRequest { number } } }',
        { sha },
      )
      if (answer.why) throw new AutoMergeRefused(repo, number, answer.why)
    },

    // GraphQL only: the REST API cannot take a pull request out of draft.
    async markReadyForReview(repo, token, number, asked) {
      const title = await guard(asked)
      const answer = await onPullRequest(
        repo,
        token,
        number,
        'mutation($id: ID!, $title: String!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { number } } updatePullRequest(input: { pullRequestId: $id, title: $title }) { pullRequest { number } } }',
        { title },
      )
      if (answer.why) {
        throw new Error(
          `GitHub would not mark ${repo}#${number} ready for review: ${answer.why}. A draft pull request cannot be merged: mark it ready for review by hand, or let the GitHub App write pull requests.`,
        )
      }
    },

    // GraphQL only, like taking it out of draft.
    async convertToDraft(repo, token, number) {
      const answer = await onPullRequest(
        repo,
        token,
        number,
        'mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { number } } }',
      )
      if (answer.why) {
        throw new Error(`GitHub would not make ${repo}#${number} a draft: ${answer.why}`)
      }
    },

    async disableAutoMerge(repo, token, number) {
      const answer = await onPullRequest(
        repo,
        token,
        number,
        'mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { number } } }',
      )
      if (answer.why) {
        throw new Error(`GitHub could not turn auto-merge off on ${repo}#${number}: ${answer.why}`)
      }
    },

    async checkReports(repo, token, sha) {
      const runs = await reportPages<{
        name: string
        status: string
        conclusion: string | null
        html_url: string | null
        output?: { summary?: string | null; text?: string | null }
      }>(
        repo,
        token,
        `/commits/${sha}/check-runs`,
        `reading the check runs of ${sha.slice(0, 7)} on ${repo}`,
        (b) => b.check_runs ?? [],
      )
      const statuses = await reportPages<{
        context: string
        state: string
        description: string | null
        target_url: string | null
      }>(
        repo,
        token,
        `/commits/${sha}/status`,
        `reading the statuses of ${sha.slice(0, 7)} on ${repo}`,
        (b) => b.statuses ?? [],
      )
      return [
        ...runs.items.map((r) => ({
          name: r.name,
          state: runState(r.status, r.conclusion),
          detail: [r.output?.summary, r.output?.text].filter(Boolean).join('\n'),
          url: r.html_url ?? '',
        })),
        ...statuses.items.map((s) => ({
          name: s.context,
          state: statusState(s.state),
          detail: s.description ?? '',
          url: s.target_url ?? '',
        })),
      ]
    },

    async deleteBranch(repo, token, branch) {
      const response = await call(repo, token, `/git/refs/heads/${branch}`, { method: 'DELETE' })
      // 422 is what GitHub answers for a ref that does not exist.
      await ensure(response, `deleting ${branch} on ${repo}`, [204, 404, 422])
    },

    async postPullRequestReview(repo, token, number, input) {
      const body = await guard(input.body)
      const response = await ensure(
        await call(repo, token, `/pulls/${number}/reviews`, {
          method: 'POST',
          body: JSON.stringify({ commit_id: input.sha, body, event: 'COMMENT' }),
        }),
        `reviewing ${repo}#${number}`,
        [200],
      )
      return String(((await response.json()) as { id: number }).id)
    },

    async reviewedCommits(repo, token, number, marker, author) {
      const found: string[] = []
      // Every page: a pull request with many reviews must still show the one this factory posted.
      for (let page = 1; ; page++) {
        const response = await ensure(
          await call(repo, token, `/pulls/${number}/reviews?per_page=100&page=${page}`),
          `listing the reviews of ${repo}#${number}`,
          [200],
        )
        const reviews = (await response.json()) as {
          body?: string | null
          commit_id?: string
          user?: { login?: string } | null
        }[]
        for (const review of reviews) {
          if (review.user?.login === author && review.body?.includes(marker) && review.commit_id) {
            found.push(review.commit_id)
          }
        }
        if (reviews.length < 100) return found
      }
    },

    async commentOnIssue(repo, token, issueNumber, asked) {
      const tracked = await trackerFor(repo, issueNumber)
      // A tracker's source guards its own comment (`linear/source.ts`).
      if (tracked) return tracked.source.comment(tracked.id, asked)
      const body = await guard(asked)
      const response = await ensure(
        await call(repo, token, `/issues/${issueNumber}/comments`, {
          method: 'POST',
          body: JSON.stringify({ body }),
        }),
        `commenting on ${repo}#${issueNumber}`,
        [201],
      )
      return String(((await response.json()) as { id: number }).id)
    },

    async reopenPullRequest(repo, token, number) {
      await ensure(
        await call(repo, token, `/pulls/${number}`, {
          method: 'PATCH',
          body: JSON.stringify({ state: 'open' }),
        }),
        `reopening ${repo}#${number}`,
        [200],
      )
    },

    async closePullRequest(repo, token, number) {
      await ensure(
        await call(repo, token, `/pulls/${number}`, {
          method: 'PATCH',
          body: JSON.stringify({ state: 'closed' }),
        }),
        `closing ${repo}#${number}`,
        [200],
      )
    },

    async closeIssue(repo, token, issueNumber) {
      const tracked = await trackerFor(repo, issueNumber)
      if (tracked) return tracked.source.close(tracked.id)
      await ensure(
        await call(repo, token, `/issues/${issueNumber}`, {
          method: 'PATCH',
          body: JSON.stringify({ state: 'closed', state_reason: 'completed' }),
        }),
        `closing ${repo}#${issueNumber}`,
        [200],
      )
    },

    async collaboratorPermission(repo, token, login) {
      const response = await call(
        repo,
        token,
        `/collaborators/${encodeURIComponent(login)}/permission`,
      )
      if (response.status === 404) return 'none'
      await ensure(response, `reading collaborator permission on ${repo}`, [200])
      const { permission } = await response.json()
      return typeof permission === 'string' ? permission : 'unknown'
    },

    async listIssueComments(repo, token, issueNumber, since) {
      const tracked = await trackerFor(repo, issueNumber)
      if (tracked) {
        // A workspace member who is not the factory is the Linear counterpart of a repository member.
        return (await tracked.source.listComments(tracked.id, since)).map((c) => ({
          id: c.id,
          body: c.body,
          author: c.author,
          authorType: c.trusted ? 'User' : 'Bot',
          association: c.trusted ? 'MEMBER' : 'NONE',
          createdAt: c.createdAt,
        }))
      }
      const comments = await listPages<RawComment>(
        repo,
        token,
        `/issues/${issueNumber}/comments?since=${encodeURIComponent(since.toISOString())}`,
        `listing comments on ${repo}#${issueNumber}`,
      )
      return comments.map(commentOf)
    },

    async listRepositoryIssueComments(repo, token, since) {
      const path = `/issues/comments?since=${encodeURIComponent(since.toISOString())}&sort=created&direction=asc`
      const what = `listing issue comments on ${repo}`
      const comments: RepositoryIssueComment[] = []
      const seen = new Set<string>()
      for (let page = 1; page <= MAX_LIST_PAGES; page++) {
        const response = await ensure(await call(repo, token, paged(path, page)), what, [200])
        const got = (await response.json()) as (RawComment & { issue_url?: string })[]
        for (const c of got) {
          const id = String(c.id)
          const issueNumber = Number(/\/issues\/(\d+)$/.exec(c.issue_url ?? '')?.[1])
          if (seen.has(id) || !Number.isInteger(issueNumber)) continue
          seen.add(id)
          comments.push({ ...commentOf(c), issueNumber })
        }
        if (got.length < 100) return { comments, complete: true }
      }
      return { comments, complete: false }
    },
  }
}

type RawComment = {
  id: number
  body?: string
  user?: { login: string; type: string; id?: number } | null
  author_association: string
  created_at: string
}

function commentOf(c: RawComment): IssueComment {
  return {
    id: String(c.id),
    body: c.body ?? '',
    author: c.user?.login ?? '',
    authorType: c.user?.type ?? '',
    ...(typeof c.user?.id === 'number' ? { authorId: c.user.id } : {}),
    association: c.author_association,
    createdAt: new Date(c.created_at),
  }
}
