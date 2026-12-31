import { issueRef } from './item-ref'
import { and, eq, inArray, isNull } from 'drizzle-orm'

import type { Database } from '../db'
import { task, watch } from '../db/schema'
import type { GithubApp } from '../github/app'
import type { CommitChecks, GithubApi } from '../github/pulls'
import { ownMessage as message } from './error-message'
import { recoveredDetail, revertNumber, revertStateOf, supersededBy } from './red-watch'

/** What the checks on a commit say, without waiting for ones that have not finished. */
export type MainState = { state: 'green' | 'red' | 'pending' | 'none'; failing: string[] }

/** A run that ended in one of these means the commit is broken. A cancelled run says nothing. */
const BROKEN = new Set(['failure', 'timed_out', 'action_required', 'startup_failure'])

/**
 * Reads a commit's check runs and statuses. A failing check makes it red even while others still run,
 * because waiting would only delay the revert. No checks at all is `none`, which is not green: nothing
 * said the commit is fine.
 */
export function classify(checks: CommitChecks): MainState {
  const failing = checks.checkRuns
    .filter((r) => r.status === 'completed' && r.conclusion !== null && BROKEN.has(r.conclusion))
    .map((r) => r.name)
  if (checks.statuses === 'failure' || checks.statuses === 'error') failing.push('commit status')
  if (failing.length > 0) return { state: 'red', failing }
  const running = checks.checkRuns.some((r) => r.status !== 'completed')
  if (running || checks.statuses === 'pending') return { state: 'pending', failing: [] }
  if (checks.checkRuns.length === 0 && checks.statuses === 'none')
    return { state: 'none', failing: [] }
  return { state: 'green', failing: [] }
}

/**
 * `classify` for a decision to merge, publish or release: green only when at least one check run or the
 * commit statuses succeeded. A cancelled run is pending, since it may be run again and nothing said the
 * commit is fine; checks that were all skipped or neutral are `none`. The release watch keeps `classify`,
 * where a cancelled run saying nothing is the right reading for a revert.
 */
export function releaseState(checks: CommitChecks): MainState {
  const seen = classify(checks)
  if (seen.state !== 'green') return seen
  const ran = checks.checkRuns.filter((r) => r.status === 'completed')
  if (ran.some((r) => r.conclusion === 'cancelled')) return { state: 'pending', failing: [] }
  const succeeded = ran.some((r) => r.conclusion === 'success') || checks.statuses === 'success'
  return succeeded ? seen : { state: 'none', failing: [] }
}

/** The names of the checks that failed, each commit status by its own context when it is known. */
function failedNames(checks: CommitChecks): string[] {
  const names = checks.checkRuns
    .filter((r) => r.status === 'completed' && r.conclusion !== null && BROKEN.has(r.conclusion))
    .map((r) => r.name)
  if (checks.statusContexts) {
    for (const s of checks.statusContexts) {
      if (s.state === 'failure' || s.state === 'error') names.push(s.context)
    }
  } else if (checks.statuses === 'failure' || checks.statuses === 'error') {
    names.push('commit status')
  }
  return names
}

/** What the merge commit's checks say once the ones that already failed on its first parent are set aside. */
export type ReleaseState = Omit<MainState, 'state'> & {
  state: MainState['state'] | 'base'
  /** The checks that failed on the merge commit and on its parent: the base's, not the release's. */
  base: string[]
}

/**
 * Red only for checks that failed on the merge commit and did not fail on its first parent. When every
 * failure is the parent's, the release is not blamed: it is `pending` while other checks still run, and
 * `base` once none does, which says nothing about the release either way.
 */
export function blameRelease(merge: CommitChecks, parent: CommitChecks | null): ReleaseState {
  const seen = classify(merge)
  if (seen.state !== 'red') return { ...seen, base: [] }
  const before = new Set(parent ? failedNames(parent) : [])
  const failed = failedNames(merge)
  const own = failed.filter((n) => !before.has(n))
  const base = failed.filter((n) => before.has(n))
  if (own.length > 0) return { state: 'red', failing: own, base }
  const running = merge.checkRuns.some((r) => r.status !== 'completed')
  return { state: running || merge.statuses === 'pending' ? 'pending' : 'base', failing: [], base }
}

/** How long after a release the watch waits for checks to report before it gives up. */
export const WATCH_WINDOW_MS = 60 * 60_000

export type WatchDeps = {
  db: Database
  github: GithubApp
  api: GithubApi
  now?: () => Date
  windowMs?: number
}

export type WatchResult = {
  green: number[]
  red: number[]
  silent: number[]
  waiting: number
  /** The watches this pass could not finish, each with what went wrong. The others went on. */
  errors: { id: number; repository: string; error: string }[]
}

/** The line the cron logs for a pass, or null when nothing ended and nothing failed. */
export function watchLog(result: WatchResult): string | null {
  const ended = result.red.length + result.green.length + result.silent.length
  if (ended === 0 && result.errors.length === 0) return null
  return JSON.stringify({ event: 'watch_main', ...result })
}

function failingDetail(seen: ReleaseState): string {
  const base = seen.base.length > 0 ? `; left to the base: ${seen.base.join(', ')}` : ''
  return `failing: ${seen.failing.join(', ')}${base}`
}

function revertBody(input: {
  title: string
  issueNumber: number
  pullRequestNumber: number
  sha: string
  tag: string | null
  failing: string[]
}): string {
  return [
    `The default branch went red after ${input.tag ? `the release ${input.tag}` : 'a release'} of ${issueRef(input.issueNumber)} (${input.title}).`,
    '',
    `The checks on the merge commit \`${input.sha.slice(0, 7)}\` failed: ${input.failing.map((f) => `\`${f}\``).join(', ')}.`,
    '',
    `This pull request reverts #${input.pullRequestNumber}. The factory opened it and will not merge it: a person decides, because a revert can itself be wrong, for instance when later commits built on the one it undoes.`,
    '',
  ].join('\n')
}

type Open = { w: typeof watch.$inferSelect; title: string; issueNumber: number }
type Pass = {
  now: Date
  windowMs: number
  end: (id: number, status: 'green' | 'red' | 'silent', fields?: object) => Promise<boolean>
  result: WatchResult
}
type Read = { token: string; seen: ReleaseState }

/** Reads the merge commit's checks, and its first parent's when the merge commit is red. */
async function readRelease(deps: WatchDeps, w: Open['w']): Promise<Read> {
  const { token } = await deps.github.installationToken(w.repository)
  const merged = await deps.api.commitChecks(w.repository, token, w.sha)
  let parent: CommitChecks | null = null
  if (classify(merged).state === 'red') {
    const first = await deps.api.firstParent(w.repository, token, w.sha)
    if (first) parent = await deps.api.commitChecks(w.repository, token, first)
  }
  return { token, seen: blameRelease(merged, parent) }
}

const expired = (pass: Pass, w: Open['w']) =>
  pass.now.getTime() - w.startedAt.getTime() > pass.windowMs

/**
 * One watch. A read that fails is reported in `errors` and leaves the watch open while the window
 * lasts (so no revert is opened on a guess), then ends it `silent` with the error on the row, so one
 * broken repository never keeps its watch open for ever.
 */
async function watchOne(deps: WatchDeps, pass: Pass, item: Open): Promise<void> {
  const { w } = item
  let read: Read
  try {
    read = await readRelease(deps, w)
  } catch (error) {
    pass.result.errors.push({ id: w.id, repository: w.repository, error: message(error) })
    if (!expired(pass, w)) return
    const minutes = Math.round(pass.windowMs / 60_000)
    const detail = `the checks could not be read after ${minutes} minutes: ${message(error)}`
    if (await pass.end(w.id, 'silent', { detail })) pass.result.silent.push(w.id)
    return
  }
  await settle(deps, pass, item, read)
}

/** What a watch whose checks were read becomes: red (with a revert), green, silent or still waiting. */
async function settle(
  deps: WatchDeps,
  pass: Pass,
  { w, title, issueNumber }: Open,
  { token, seen }: Read,
): Promise<void> {
  const { now, windowMs, end, result } = pass

  if (seen.state === 'red') {
    // Taken before the revert is made, so two passes cannot open two. It stays `reverting`, not
    // `red`, until the attempt is over: a red watch is read as "no revert was opened" if it has none.
    const taken = await deps.db
      .update(watch)
      .set({ status: 'reverting', detail: failingDetail(seen) })
      .where(and(eq(watch.id, w.id), eq(watch.status, 'watching')))
      .returning({ id: watch.id })
    if (taken.length === 0) return
    result.red.push(w.id)
    let revertUrl: string | null = null
    let detail = failingDetail(seen)
    try {
      const revert = await deps.api.revertPullRequest(w.repository, token, w.pullRequestNumber, {
        title: `Revert: ${title} (${issueRef(issueNumber)})`,
        body: revertBody({
          title,
          issueNumber,
          pullRequestNumber: w.pullRequestNumber,
          sha: w.sha,
          tag: w.tag,
          failing: seen.failing,
        }),
      })
      revertUrl = revert.url
    } catch (error) {
      detail += `; no revert was opened: ${message(error)}`
    }
    await deps.db
      .update(watch)
      .set({
        status: 'red',
        endedAt: now,
        revertUrl,
        revertState: revertUrl ? 'open' : null,
        detail,
      })
      .where(eq(watch.id, w.id))
  } else if (seen.state === 'base') {
    const detail = `left to the base, failing on the parent too: ${seen.base.join(', ')}`
    if (await end(w.id, 'silent', { detail })) result.silent.push(w.id)
  } else if (seen.state === 'green') {
    if (await end(w.id, 'green')) result.green.push(w.id)
  } else if (expired(pass, w)) {
    const why =
      seen.state === 'none' ? 'no check reported on the merge commit' : 'checks were still running'
    const left = seen.base.length > 0 ? `; left to the base: ${seen.base.join(', ')}` : ''
    if (
      await end(w.id, 'silent', {
        detail: `${why} after ${Math.round(windowMs / 60_000)} minutes${left}`,
      })
    ) {
      result.silent.push(w.id)
    }
  } else {
    result.waiting += 1
  }
}

/**
 * Looks at every release under watch. Green ends the watch, red opens a pull request that reverts the
 * merge (and nothing merges it), and checks that never report end it as `silent` once the window is
 * over. Nothing in here calls a merge: the revert is only ever opened.
 */
export async function pollWatches(deps: WatchDeps): Promise<WatchResult> {
  const now = (deps.now ?? (() => new Date()))()
  const windowMs = deps.windowMs ?? WATCH_WINDOW_MS
  const open = await deps.db
    .select({ w: watch, title: task.issueTitle, issueNumber: task.issueNumber })
    .from(watch)
    .innerJoin(task, eq(task.id, watch.taskId))
    .where(eq(watch.status, 'watching'))
  const result: WatchResult = { green: [], red: [], silent: [], waiting: 0, errors: [] }

  const end = async (id: number, status: 'green' | 'red' | 'silent', fields: object = {}) => {
    const done = await deps.db
      .update(watch)
      .set({ status, endedAt: now, ...fields })
      .where(and(eq(watch.id, id), eq(watch.status, 'watching')))
      .returning({ id: watch.id })
    return done.length > 0
  }

  // Each watch on its own: one that fails is reported and the pass goes on with the others.
  for (const item of open) {
    try {
      await watchOne(deps, { now, windowMs, end, result }, item)
    } catch (error) {
      result.errors.push({ id: item.w.id, repository: item.w.repository, error: message(error) })
    }
  }
  return result
}

/**
 * Ends every red watch a later release of the same branch passed (#1965): the default branch is green again, so
 * the alert leaves the inbox. It is marked acknowledged, like one a person dealt with, and its detail says which
 * release ended it. Returns the ids it ended.
 */
export async function endRecoveredWatches(db: Database, now = new Date()): Promise<number[]> {
  const red = await db
    .select()
    .from(watch)
    .where(and(eq(watch.status, 'red'), isNull(watch.acknowledgedAt)))
  if (red.length === 0) return []
  const green = await db
    .select()
    .from(watch)
    .where(
      and(
        eq(watch.status, 'green'),
        inArray(watch.repository, [...new Set(red.map((w) => w.repository))]),
      ),
    )
  const ended: number[] = []
  for (const w of red) {
    const by = supersededBy(w, green)
    if (!by) continue
    const done = await db
      .update(watch)
      .set({ acknowledgedAt: now, detail: recoveredDetail(w.detail, by) })
      .where(and(eq(watch.id, w.id), eq(watch.status, 'red'), isNull(watch.acknowledgedAt)))
      .returning({ id: watch.id })
    if (done.length > 0) ended.push(w.id)
  }
  return ended
}

export type RevertStateResult = {
  read: number
  /** The revert pull requests this pass could not read, each with what went wrong. The others went on. */
  errors: { id: number; repository: string; error: string }[]
}

/**
 * Reads the revert pull request of every red watch still in the inbox whose revert was last seen open (or never
 * read), and keeps its state as GitHub reports it: open, merged or closed (#1965). A merged or closed revert is
 * not read again. A read that fails leaves the row as it was.
 */
export async function refreshRevertStates(
  deps: Pick<WatchDeps, 'db' | 'github' | 'api'>,
): Promise<RevertStateResult> {
  const rows = await deps.db
    .select()
    .from(watch)
    .where(and(eq(watch.status, 'red'), isNull(watch.acknowledgedAt)))
  const result: RevertStateResult = { read: 0, errors: [] }
  for (const w of rows) {
    if (!w.revertUrl || w.revertState === 'merged' || w.revertState === 'closed') continue
    const number = revertNumber(w.revertUrl)
    if (number === null) continue
    try {
      const { token } = await deps.github.installationToken(w.repository)
      const pr = await deps.api.readPullRequest(w.repository, token, number)
      const state = revertStateOf(pr)
      result.read += 1
      if (state !== w.revertState)
        await deps.db.update(watch).set({ revertState: state }).where(eq(watch.id, w.id))
    } catch (error) {
      result.errors.push({ id: w.id, repository: w.repository, error: message(error) })
    }
  }
  return result
}
