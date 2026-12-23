import { issueRef } from './item-ref'
import { and, eq, inArray, isNotNull, like, notExists, notLike, or } from 'drizzle-orm'

import type { Database } from '../db'
import { delivery, publication, task } from '../db/schema'
import { fetchIssue } from '../github/issues'
import type { GithubApi } from '../github/pulls'

import { publishedPackagesChanged } from './changed-packages'
import { errorMessage } from './error-message'
import { claimedUnrecorded, closeOpenIssue, releaseResolved } from './resolved-release'
import { enterStage } from './stages'
import { SUPERSEDED } from './stalled-publication'

/** A release that reached the release branch: what it promoted, under which tags, and who decided. */
export type Shipment = {
  repository: string
  token: string
  /** The commit on the release branch. A task is in the release when its merge is in this history. */
  promotedSha: string
  releaseBranch: string
  /** The task the release was asked for: it is in the release whatever the history says. */
  askedTaskId: number
  actor: string
  /** The tags the release is available under; the first one names it. */
  tags: { tag: string; url: string }[]
  /** Who made the tags, said after the promotion in the comment, when it was not the factory. */
  publishedBy?: string
  /** Added to the `released` stage of every task. */
  detail?: Record<string, unknown>
}

export type Shipped = {
  released: number[]
  /** Tasks resolved with no change whose resolving commit the promotion carries, now released too. */
  resolved: number[]
  /** Issues that could not be commented on or closed, as `#<number>: <why>`. The release stands. */
  issueErrors: string[]
}

/** What a publication's detail adds when issues of the release could not be closed. */
export const unclosedNote = (shipped: Shipped) =>
  shipped.issueErrors.length ? `; issues not closed: ${shipped.issueErrors.join('; ')}` : ''

const message = errorMessage

/** What every released issue is told: where the fix is, and how it got there. */
export const availableIn = (s: Shipment) =>
  [
    `Available in ${s.tags.map((t) => `\`${t.tag}\` (${t.url})`).join(', ')}.`,
    '',
    `Released by ${s.actor}: the promotion \`${s.promotedSha.slice(0, 7)}\` to \`${s.releaseBranch}\`${s.publishedBy ? `, published by ${s.publishedBy}` : ''}.`,
    '',
  ].join('\n')

const releasedOn = (s: Shipment) =>
  `Released by ${s.actor}: the promotion \`${s.promotedSha.slice(0, 7)}\` to \`${s.releaseBranch}\`${s.publishedBy ? `, published by ${s.publishedBy}` : ''}.`

/** Whether every tag of the release names a package, as changesets tags do (`name@version`). */
const isChangesets = (s: Shipment) => s.tags.length > 0 && s.tags.every((t) => packageOf(t.tag))

/** What an issue is told when the release published no package its change is in. */
const onBranchOnly = (s: Shipment, why: string) =>
  [
    `Released to \`${s.releaseBranch}\` in ${s.promotedSha.slice(0, 7)}; ${why}.`,
    '',
    releasedOn(s),
    '',
  ].join('\n')

/**
 * The tags of a release that hold a task's change: every tag of a release that is not a changesets one; for a
 * changesets release, the published packages the task's merge changed. `none` says why no published version holds
 * it, and `unknown` that it could not be read.
 */
export type OwnVersions = { tags: Shipment['tags'] } | { none: string; unknown?: true }

export async function versionsFor(
  api: GithubApi,
  s: Shipment,
  mergedSha: string | null,
): Promise<OwnVersions> {
  if (!isChangesets(s)) return { tags: s.tags }
  if (!mergedSha) return { none: 'it changed no package, so no published version contains it' }
  try {
    const files = await api.changedFiles(s.repository, s.token, `${mergedSha}^`, mergedSha)
    const changed = new Set(
      await publishedPackagesChanged(api, s.repository, s.token, { head: mergedSha, files }),
    )
    const tags = s.tags.filter((t) => changed.has(packageOf(t.tag)!))
    if (tags.length > 0) return { tags }
    return { none: 'the packages it changed are not published to npm' }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'issue_packages_unread',
        repository: s.repository,
        error: message(error),
      }),
    )
    return { none: 'which published packages contain it could not be determined', unknown: true }
  }
}

/** What the `released` stage of a task records of the versions that hold it (`shipmentOf` reads it); nothing when unread. */
export const versionsDetail = (own: OwnVersions): { versions?: string[] } =>
  'tags' in own ? { versions: own.tags.map((t) => t.tag) } : own.unknown ? {} : { versions: [] }

/**
 * What a task's issue is told. A changesets release names only the published packages the task's merge
 * changed; a task that changed none, or whose packages cannot be read, is told it reached the branch.
 */
export async function issueComment(
  api: GithubApi,
  s: Shipment,
  mergedSha: string | null,
  own?: OwnVersions,
): Promise<string> {
  const found = own ?? (await versionsFor(api, s, mergedSha))
  if ('tags' in found) return availableIn({ ...s, tags: found.tags })
  return onBranchOnly(s, found.none)
}

type IssueOutcome = { issueComment?: string; issueClosed?: true; issueError?: string }

/** Keep each confirmed action even if the next fails. The release already happened. */
async function announce(
  api: GithubApi,
  s: Shipment,
  issueNumber: number,
  body: string,
): Promise<IssueOutcome> {
  const outcome: IssueOutcome = {}
  try {
    await api.commentOnIssue(s.repository, s.token, issueNumber, body)
    outcome.issueComment = body
    await api.closeIssue(s.repository, s.token, issueNumber)
    outcome.issueClosed = true
  } catch (error) {
    outcome.issueError = `${issueRef(issueNumber)}: ${message(error)}`
  }
  return outcome
}

/** Whether a task is in the release and not already released under its first tag. */
async function belongs(
  deps: { db: Database; api: GithubApi },
  s: Shipment,
  t: typeof task.$inferSelect,
): Promise<boolean> {
  const known = await deps.db
    .select({ id: delivery.id })
    .from(delivery)
    .where(and(eq(delivery.taskId, t.id), eq(delivery.tag, s.tags[0].tag)))
  if (known.length > 0) return false
  if (t.id === s.askedTaskId) return true
  return deps.api.contains(s.repository, s.token, s.promotedSha, t.mergedSha!)
}

/** The kinds of a failed publication whose tasks any later release that contains their merge carries. */
export const UNTAGGED_KINDS = ['tag', 'own_tag'] as const

/**
 * A failed publication of the repository that a later promotion superseded, a tag whose workflow failed, or the
 * factory's own release whose tag could not be created after the merge (`own_tag`).
 */
export const supersededOrTag = (repo: string) =>
  and(
    eq(publication.repository, repo),
    eq(publication.status, 'failed'),
    or(inArray(publication.kind, [...UNTAGGED_KINDS]), like(publication.detail, `${SUPERSEDED} %`)),
  )

/** A failed publication of the repository that failed for itself: its run ended and published nothing. */
const failedForItself = (repo: string) =>
  and(
    eq(publication.repository, repo),
    eq(publication.status, 'failed'),
    eq(publication.kind, 'changesets'),
    notLike(publication.detail, `${SUPERSEDED} %`),
  )

/**
 * The tasks of a publication that failed and that no release carried yet. A failed publication published
 * nothing, so its tasks wait in `released` for the next release that contains their merge.
 */
const failedUnreleased = (db: Database, repo: string) =>
  and(
    inArray(
      task.id,
      db
        .select({ id: publication.taskId })
        .from(publication)
        .where(or(supersededOrTag(repo), failedForItself(repo))),
    ),
    noRelease(db),
  )

/** No delivery of kind `release` records the task. */
const noRelease = (db: Database) =>
  notExists(
    db
      .select({ id: delivery.id })
      .from(delivery)
      .where(and(eq(delivery.taskId, task.id), eq(delivery.kind, 'release'))),
  )

/**
 * Integrated work a release claimed (`released`, with no stage event) and that no release recorded: the release
 * was cut between the claim and its shipment (#781), so the next release that contains its merge finishes it.
 * A claimed resolved anchor has no merge: `shipResolved` releases it by its resolving commit.
 */
const claimedNotShipped = (db: Database) =>
  and(claimedUnrecorded, isNotNull(task.mergedSha), noRelease(db))

/**
 * Whether a task's issue is read before it is told, and told only if still open: a task released by its own
 * failed publication, or one a cut release claimed (#781). A person may have closed its issue meanwhile.
 */
export const readsIssueFirst = (
  t: Pick<typeof task.$inferSelect, 'id' | 'stage'>,
  s: Pick<Shipment, 'askedTaskId'>,
  known: { ownFailures: Set<number>; claimed: Set<number> },
) =>
  t.id !== s.askedTaskId &&
  t.stage === 'released' &&
  (known.ownFailures.has(t.id) || known.claimed.has(t.id))

/** The package a changesets tag (`name@version`) names; a tag with no version names no package. */
const packageOf = (tag: string) => {
  const at = tag.lastIndexOf('@')
  return at > 0 ? tag.slice(0, at) : undefined
}

/**
 * Whether the release publishes every published package the task's merge changed. A publication that failed
 * for itself is often one whose package had no changeset, so a later release carries its work only when it
 * publishes that package (#100). A change to no published package is carried by any release. A diff that
 * cannot be read leaves the task for a later release.
 */
async function publishesItsPackages(
  api: GithubApi,
  s: Shipment,
  t: typeof task.$inferSelect,
): Promise<boolean> {
  const merge = t.mergedSha!
  try {
    const files = await api.changedFiles(s.repository, s.token, `${merge}^`, merge)
    const changed = await publishedPackagesChanged(api, s.repository, s.token, {
      head: merge,
      files,
    })
    const released = new Set(s.tags.map((tag) => packageOf(tag.tag)))
    return changed.every((name) => released.has(name))
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'failed_publication_task_unread',
        repository: s.repository,
        taskId: t.id,
        error: message(error),
      }),
    )
    return false
  }
}

/**
 * Releases every task whose work is in the promoted commit: the one that asked for the release, each
 * finished task integrated before it, and each task of a failed publication not released yet (one that failed
 * for itself only when this release publishes its packages, and its issue closed only if still open), and each
 * task a cut release claimed and never recorded (#781), its issue also closed only if still open. Each gets a delivery per tag, moves to `released`, and its issue is
 * told where the fix is and closed. A task already holding a delivery of the first tag is left alone, so a
 * pass that runs again does not comment twice. An issue that cannot be closed is recorded on its task's
 * `released` stage and returned; the release is not undone.
 */
export async function shipContained(
  deps: { db: Database; api: GithubApi; fetchIssue?: typeof fetchIssue },
  s: Shipment,
): Promise<Shipped> {
  const candidates = await deps.db
    .select()
    .from(task)
    .where(
      and(
        eq(task.repository, s.repository),
        isNotNull(task.mergedSha),
        or(
          eq(task.stage, 'done'),
          eq(task.id, s.askedTaskId),
          failedUnreleased(deps.db, s.repository),
          claimedNotShipped(deps.db),
        ),
      ),
    )
  const ownFailures = new Set(
    (
      await deps.db
        .select({ id: publication.taskId })
        .from(publication)
        .where(failedForItself(s.repository))
    ).map((row) => row.id),
  )
  const claimed = new Set(
    (
      await deps.db
        .select({ id: task.id })
        .from(task)
        .where(
          and(
            eq(task.repository, s.repository),
            claimedNotShipped(deps.db),
            // A task of a failed publication keeps what that publication decides for its issue.
            notExists(
              deps.db
                .select({ id: publication.id })
                .from(publication)
                .where(eq(publication.taskId, task.id)),
            ),
          ),
        )
    ).map((row) => row.id),
  )
  const read = deps.fetchIssue ?? fetchIssue
  const shipped: Shipped = { released: [], resolved: [], issueErrors: [] }
  for (const t of candidates) {
    if (!(await belongs(deps, s, t))) continue
    const readFirst = readsIssueFirst(t, s, { ownFailures, claimed })
    // A task released by its own failed publication is carried only by a release of its packages.
    const ownFailure = readFirst && ownFailures.has(t.id)
    if (ownFailure && !(await publishesItsPackages(deps.api, s, t))) continue
    await deps.db.insert(delivery).values(
      s.tags.map((tag) => ({
        taskId: t.id,
        kind: 'release' as const,
        tag: tag.tag,
        url: tag.url,
        sha: s.promotedSha,
        actor: s.actor,
      })),
    )
    const own = await versionsFor(deps.api, s, t.mergedSha)
    const body = await issueComment(deps.api, s, t.mergedSha, own)
    const outcome: IssueOutcome = readFirst
      ? {
          issueError: await closeOpenIssue(
            deps.api,
            (n) => read(s.repository, n, s.token),
            s.repository,
            s.token,
            t.issueNumber,
            body,
          ),
        }
      : await announce(deps.api, s, t.issueNumber, body)
    await enterStage(deps.db, t.id, 'released', {
      actor: s.actor,
      tag: s.tags.map((tag) => tag.tag).join(', '),
      url: s.tags[0].url,
      mergeSha: s.promotedSha,
      ...versionsDetail(own),
      ...s.detail,
      ...outcome,
    })
    shipped.released.push(t.id)
    if (outcome.issueError) shipped.issueErrors.push(outcome.issueError)
  }
  await shipResolved(deps, s, shipped)
  return shipped
}

/**
 * Releases the tasks resolved with no change that the promotion carries. An issue the agent closed when it
 * resolved gets nothing; one still open (a person resolved the task from the panel) is told where the fix is
 * and closed; a state that cannot be read is not taken as open, and a failure is kept on the `released`
 * stage and returned. A task that could not be compared is
 * logged and left for the `catch-up` cron; the release stands.
 */
async function shipResolved(
  deps: { db: Database; api: GithubApi; fetchIssue?: typeof fetchIssue },
  s: Shipment,
  shipped: Shipped,
) {
  const read = deps.fetchIssue ?? fetchIssue
  // Resolved with no change, a task is in no published package of its own.
  const own = await versionsFor(deps.api, s, null)
  const resolved = await releaseResolved(deps, {
    afterRelease: async (row) =>
      closeOpenIssue(
        deps.api,
        (n) => read(s.repository, n, s.token),
        s.repository,
        s.token,
        row.issueNumber,
        await issueComment(deps.api, s, null, own),
      ),
    repository: s.repository,
    token: s.token,
    releaseRef: s.promotedSha,
    releaseBranch: s.releaseBranch,
    actor: s.actor,
    mergeSha: s.promotedSha,
    detail: {
      tag: s.tags.map((tag) => tag.tag).join(', '),
      url: s.tags[0].url,
      ...versionsDetail(own),
    },
  })
  shipped.resolved = resolved.released
  shipped.issueErrors.push(...(resolved.issueErrors ?? []))
  if (resolved.errors.length > 0) {
    console.error(
      JSON.stringify({
        event: 'resolved_release_failed',
        repository: s.repository,
        errors: resolved.errors,
      }),
    )
  }
}
