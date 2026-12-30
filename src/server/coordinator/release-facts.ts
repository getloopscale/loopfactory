import { and, asc, desc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm'

import type { Database } from '../db'
import { coordinatorAction, publication, releaseWait, repository, task, watch } from '../db/schema'
import { PRE_RELEASE_BRANCH, releaseBranchOf } from '../factory/branches'
import type { ReleaseMode } from '../factory/deliver'
import { readOf, unread, type Read } from '../factory/doctor'
import { stalledPublication, type VersionChecksApi } from '../factory/stalled-publication'
import type { GithubApp } from '../github/app'
import type { GithubApi } from '../github/pulls'

import type { ReadIssue } from './draft'
import type { ReleasedIssue } from './exceptions'
import {
  attemptDue,
  eligibleTasks,
  failingNames,
  needsRecovery,
  trainHolds,
  type RedRecovery,
  type ResolvedCandidate,
  type ReleaseBranchState,
  type RepositoryReleaseFacts,
  type WaitingPublication,
} from './release-train'

/**
 * What the release train reads of each enabled repository, and nothing else: its release mode, its tasks
 * with integrated work, a release or a publication in flight (since when a publication
 * waits and, for one whose Version Packages pull request is not merged, its checks), the last watch of its
 * release branch, then, only when the train does not hold it, the head of the pre-release branch, the
 * decisions already recorded on that head, the release that waited on it and the labels of the issues. It
 * decides nothing (`release-train.ts` does). A read of GitHub that fails is handed over as not read and
 * becomes an `unknown` exception.
 */

export type ReleaseFactsDeps = {
  db: Database
  github: Pick<GithubApp, 'installationToken'>
  api: Pick<GithubApi, 'branchAhead' | 'defaultBranch' | 'commitChecks' | 'contains'> &
    VersionChecksApi
  readIssue: ReadIssue
  /** The release mode of a repository that has none of its own (`FACTORY_RELEASE_MODE`). */
  releaseMode: ReleaseMode
  now?: () => Date
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function releasable(db: Database, repo: string) {
  const rows = await db
    .select({ taskId: task.id, issueNumber: task.issueNumber, mergedSha: task.mergedSha })
    .from(task)
    .where(and(eq(task.repository, repo), eq(task.stage, 'done'), isNotNull(task.mergedSha)))
    .orderBy(asc(task.id))
  return rows.map((r) => ({ ...r, mergedSha: r.mergedSha! }))
}

/** The tasks resolved with no change that no release holds: released once a promotion holds their commit. */
async function resolvedCandidates(db: Database, repo: string): Promise<ResolvedCandidate[]> {
  const rows = await db
    .select({ taskId: task.id, issueNumber: task.issueNumber, resolvedSha: task.resolvedSha })
    .from(task)
    .where(
      and(
        eq(task.repository, repo),
        eq(task.stage, 'done'),
        isNotNull(task.resolvedSha),
        isNull(task.mergedSha),
      ),
    )
    .orderBy(asc(task.id))
  return rows.map((r) => ({ ...r, resolvedSha: r.resolvedSha! }))
}

/**
 * The publication of the repository that waits, if one does, with what stalls it: the checks of its Version
 * Packages pull request, read the way `release()` reads them (`stalledPublication`), only for one whose
 * Version Packages pull request is not merged.
 */
async function waitingPublication(
  deps: ReleaseFactsDeps,
  repo: string,
): Promise<WaitingPublication | undefined> {
  const [row] = await deps.db
    .select()
    .from(publication)
    .where(and(eq(publication.repository, repo), eq(publication.status, 'waiting')))
    .orderBy(asc(publication.id))
    .limit(1)
  if (!row) return undefined
  return {
    id: row.id,
    taskId: row.taskId,
    startedAt: row.startedAt.toISOString(),
    detail: row.detail,
    stalled: await stalledOf(deps, row),
  }
}

async function stalledOf(
  deps: ReleaseFactsDeps,
  row: typeof publication.$inferSelect,
): Promise<Read<string | undefined>> {
  if (row.versionPullRequest !== null) return readOf(undefined)
  try {
    const { token } = await deps.github.installationToken(row.repository)
    return readOf(await stalledPublication(deps.api, row, token))
  } catch (error) {
    const tried = `the Version Packages pull request of publication ${row.id} of ${row.repository}`
    return unread(tried, message(error))
  }
}

async function inFlight(db: Database, repo: string): Promise<string | undefined> {
  const [waiting] = await db
    .select({ url: releaseWait.pullRequestUrl })
    .from(releaseWait)
    .where(and(eq(releaseWait.repository, repo), eq(releaseWait.status, 'waiting')))
  return waiting ? `a release waits for the checks of ${waiting.url}` : undefined
}

/**
 * The release branch as `watch-main` last saw it: still watching the last release, red until a person says
 * they dealt with it, or green (a green or silent watch, or no release yet).
 */
async function branchState(db: Database, repo: string) {
  const [last] = await db
    .select({
      sha: watch.sha,
      status: watch.status,
      detail: watch.detail,
      acknowledgedAt: watch.acknowledgedAt,
    })
    .from(watch)
    .where(eq(watch.repository, repo))
    .orderBy(desc(watch.id))
    .limit(1)
  const red = (last?.status === 'red' || last?.status === 'reverting') && !last.acknowledgedAt
  const state: ReleaseBranchState = last?.status === 'watching' ? 'watching' : red ? 'red' : 'green'
  return {
    state,
    detail: last?.detail ?? `the last release of ${repo} is ${last?.status}`,
    sha: last?.sha,
  }
}

const RELEASE_ATTEMPTS = ['release_ready', 'release_retry'] as const

/** The release decisions of the repository on this head, on whichever of its tasks they were recorded. */
async function attempts(db: Database, repo: string, head: string) {
  return db
    .select({
      kind: coordinatorAction.exceptionKind,
      outcome: coordinatorAction.outcome,
      reason: coordinatorAction.reason,
    })
    .from(coordinatorAction)
    .innerJoin(task, eq(task.id, coordinatorAction.taskId))
    .where(
      and(
        eq(task.repository, repo),
        eq(coordinatorAction.headSha, head),
        inArray(coordinatorAction.exceptionKind, [...RELEASE_ATTEMPTS]),
        ne(coordinatorAction.outcome, 'trial'),
      ),
    )
    .orderBy(asc(coordinatorAction.id))
}

/** Why the release that waited for the release branch's checks on this head was refused, if it was. */
async function waitRefusal(db: Database, repo: string, head: string) {
  const [refused] = await db
    .select({ detail: releaseWait.detail })
    .from(releaseWait)
    .where(
      and(
        eq(releaseWait.repository, repo),
        eq(releaseWait.sha, head),
        eq(releaseWait.status, 'refused'),
      ),
    )
    .orderBy(desc(releaseWait.id))
    .limit(1)
  return refused?.detail ?? undefined
}

/** The head of the pre-release branch and how many commits it holds that the release branch lacks. */
async function readHead(
  deps: ReleaseFactsDeps,
  repo: { fullName: string; releaseBranch: string | null },
  token: string,
): Promise<{ head: Read<string>; ahead?: number }> {
  const tried = `the head of ${PRE_RELEASE_BRANCH} of ${repo.fullName}`
  try {
    const base = await releaseBranchOf(deps.api, repo.fullName, token, repo)
    const branch = await deps.api.branchAhead(repo.fullName, token, base, PRE_RELEASE_BRANCH)
    if (!branch)
      return { head: unread(tried, `${repo.fullName} has no ${PRE_RELEASE_BRANCH} branch`) }
    return { head: readOf(branch.sha), ahead: branch.aheadBy }
  } catch (error) {
    return { head: unread(tried, message(error)) }
  }
}

/** The resolved tasks whose commit the head of the pre-release branch holds, each commit compared once. */
async function readContained(
  deps: ReleaseFactsDeps,
  f: RepositoryReleaseFacts,
  head: string,
  token: string,
): Promise<Read<ResolvedCandidate[]>> {
  const candidates = f.resolvedCandidates ?? []
  if (candidates.length === 0) return readOf([])
  try {
    const held = new Map<string, boolean>()
    for (const sha of new Set(candidates.map((c) => c.resolvedSha))) {
      held.set(sha, await deps.api.contains(f.repository, token, head, sha))
    }
    return readOf(candidates.filter((c) => held.get(c.resolvedSha)))
  } catch (error) {
    return unread(`whether ${short(head)} holds the commits of the resolved tasks`, message(error))
  }
}

/** The integrated tasks whose merge the head of the pre-release branch holds, each merge compared once. */
async function readIntegrated(
  deps: ReleaseFactsDeps,
  f: RepositoryReleaseFacts,
  head: string,
  token: string,
): Promise<Read<{ taskId: number; issueNumber: number }[]>> {
  try {
    const held: { taskId: number; issueNumber: number }[] = []
    for (const t of f.releasable) {
      if (await deps.api.contains(f.repository, token, head, t.mergedSha!))
        held.push({ taskId: t.taskId, issueNumber: t.issueNumber })
    }
    return readOf(held)
  } catch (error) {
    return unread(`whether ${short(head)} holds the merges of the integrated tasks`, message(error))
  }
}

const short = (sha: string) => sha.slice(0, 7)

async function readLabels(
  deps: ReleaseFactsDeps,
  f: RepositoryReleaseFacts,
  token: string,
): Promise<Read<ReleasedIssue[]>> {
  try {
    const issues = await Promise.all(
      eligibleTasks(f).map((t) => deps.readIssue(f.repository, t.issueNumber, token)),
    )
    return readOf(issues.map((issue) => ({ issue: issue.number, labels: issue.labels })))
  } catch (error) {
    return unread(`the issues ${f.repository} would release`, message(error))
  }
}

/**
 * The checks that failed on the red release commit, what `develop` reports at its head, and the checks the
 * release branch requires, which a release pull request runs on that head and waits for.
 */
async function readRecovery(
  deps: ReleaseFactsDeps,
  f: RepositoryReleaseFacts,
  at: { head: string; releaseBranch: string | null },
  token: string,
): Promise<Read<RedRecovery>> {
  const { head } = at
  const sha = f.branch.sha ?? ''
  try {
    const red = await deps.api.commitChecks(f.repository, token, sha)
    const develop = await deps.api.commitChecks(f.repository, token, head)
    const target = await releaseBranchOf(deps.api, f.repository, token, at)
    const required = await deps.api.requiredChecks(f.repository, token, target)
    return readOf({
      failing: failingNames(red.checkRuns),
      failingStatuses: red.statuses,
      developRuns: develop.checkRuns,
      developStatuses: develop.statuses,
      failingContexts: (red.statusContexts ?? [])
        .filter((s) => s.state === 'failure' || s.state === 'error')
        .map((s) => s.context),
      developContexts: develop.statusContexts ?? [],
      required,
    })
  } catch (error) {
    return unread(
      `the checks of ${sha.slice(0, 7)} and ${head.slice(0, 7)} of ${f.repository}, and the checks its release branch requires`,
      message(error),
    )
  }
}

/** What GitHub and the record say of a repository the train does not hold. */
async function lookFurther(
  deps: ReleaseFactsDeps,
  f: RepositoryReleaseFacts,
  releaseBranch: string | null,
): Promise<RepositoryReleaseFacts> {
  let token: string
  try {
    token = (await deps.github.installationToken(f.repository)).token
  } catch (error) {
    return { ...f, head: unread(`a token for ${f.repository}`, message(error)) }
  }
  const { head, ahead } = await readHead(deps, { fullName: f.repository, releaseBranch }, token)
  if (!head.read) return { ...f, head }
  const seen: RepositoryReleaseFacts = {
    ...f,
    head,
    ahead,
    resolved: await readContained(deps, f, head.value, token),
    attempts: await attempts(deps.db, f.repository, head.value),
    waitRefusal: await waitRefusal(deps.db, f.repository, head.value),
  }
  const checked = needsRecovery(seen)
    ? {
        ...seen,
        recovery: await readRecovery(deps, seen, { head: head.value, releaseBranch }, token),
      }
    : seen
  if (!attemptDue(checked)) return checked
  // The merges are compared only when a release is due, so a head the train already released costs no call.
  const held = { ...checked, integrated: await readIntegrated(deps, checked, head.value, token) }
  return attemptDue(held) ? { ...held, labels: await readLabels(deps, held, token) } : held
}

/** Why the release train reads no release for an enabled repository. */
export type ReleaseTrainSkip = {
  repository: string
  reason: 'delivery_pull_request' | 'release_mode_manual'
}

/**
 * The enabled repositories `readReleaseFacts` leaves out, with the reason, so a pass can log that the train skipped
 * them: one that keeps its own merge (#1550), and one whose release mode, or the default, is `manual`.
 */
export async function releaseTrainSkips(deps: {
  db: Database
  releaseMode: ReleaseMode
}): Promise<ReleaseTrainSkip[]> {
  const repos = await deps.db
    .select({
      fullName: repository.fullName,
      releaseMode: repository.releaseMode,
      delivery: repository.delivery,
    })
    .from(repository)
    .where(eq(repository.enabled, true))
    .orderBy(asc(repository.id))
  return repos.flatMap((repo): ReleaseTrainSkip[] => {
    if (repo.delivery !== 'integrate')
      return [{ repository: repo.fullName, reason: 'delivery_pull_request' }]
    if ((repo.releaseMode ?? deps.releaseMode) === 'manual')
      return [{ repository: repo.fullName, reason: 'release_mode_manual' }]
    return []
  })
}

/** The release facts of every enabled repository whose release mode is not `manual`. */
export async function readReleaseFacts(deps: ReleaseFactsDeps): Promise<RepositoryReleaseFacts[]> {
  const repos = await deps.db
    .select({
      fullName: repository.fullName,
      releaseMode: repository.releaseMode,
      releaseBranch: repository.releaseBranch,
    })
    .from(repository)
    // A repository that keeps the merge gets no release from the train (#1550): the factory tags nothing there.
    .where(and(eq(repository.enabled, true), eq(repository.delivery, 'integrate')))
    .orderBy(asc(repository.id))
  const out: RepositoryReleaseFacts[] = []
  for (const repo of repos) {
    const mode = repo.releaseMode ?? deps.releaseMode
    if (mode === 'manual') continue
    const at = deps.now?.() ?? new Date()
    const waiting = await waitingPublication(deps, repo.fullName)
    const f: RepositoryReleaseFacts = {
      repository: repo.fullName,
      mode,
      releasable: await releasable(deps.db, repo.fullName),
      resolvedCandidates: await resolvedCandidates(deps.db, repo.fullName),
      inFlight: await inFlight(deps.db, repo.fullName),
      ...(waiting ? { publication: waiting } : {}),
      at,
      branch: await branchState(deps.db, repo.fullName),
    }
    out.push(trainHolds(f) ? f : await lookFurther(deps, f, repo.releaseBranch))
  }
  return out
}
