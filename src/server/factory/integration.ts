import { and, desc, eq, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { decision, repository as repositories, stageEvent, task } from '../db/schema'
import type { GithubApp } from '../github/app'
import {
  autoMergeOrMergeable,
  pullRequestMismatch,
  titleToRestore,
  type GithubApi,
  type OpenedPullRequest,
} from '../github/pulls'

import { integrationBranch, PRE_RELEASE_BRANCH } from './branches'
import { createPreRelease, release, ReleaseAlreadyRefused } from './deliver'
import type { ReleaseMode } from './deliver'
import {
  integrationHeldUntil,
  pinPromotion,
  type Pinned,
  type PromotionDeps,
} from './promotion-merge'
import { selfCiRefusal } from './self-ci'

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** GitHub failing: not a refusal of the work, so whatever was doing it fails and repeats. */
export const GITHUB_SERVER_ERROR = /^GitHub answered 5\d\d\b/

/** Whether an error is GitHub failing, which surfaces instead of being taken for a refusal. */
const isGithubFailing = (error: unknown) => GITHUB_SERVER_ERROR.test(message(error))

/** What the factory handed over, or why it could not. A failure to hand over never fails the task. */
export type Handed = { tag: string; url: string } | { error: string }

/** Where the pre-release branch is after an integration, or why it could not follow. */
export type Advanced = Pinned & {
  /** The pre-release branch advanced, and this is where it is. */
  developSha?: string
  developError?: string
  /**
   * Where the work waits to reach the pre-release branch when GitHub would not let the factory advance it
   * (a protected branch): a pull request from the integration branch, which GitHub merges through
   * auto-merge pinned to the head the factory saw (`pinPromotion`).
   */
  developPullRequest?: string
}

/** What the integration did, or why it did not happen. Nothing set means it did not run. */
export type Integrated = Advanced & {
  /** The pull request was merged, and this is the commit on the integration branch. */
  mergedSha?: string
  /** GitHub refused to merge the pull request, which stays open for a person. */
  error?: string
  /**
   * The integration branch requires these checks, so GitHub merges the pull request through auto-merge once
   * they pass, and the `integrate-after-ci` cron finishes the integration then.
   */
  awaitingChecks?: string[]
  /**
   * A promotion into the pre-release branch holds new integrations out until then, so the pull request
   * waits unmerged and the `integrate-after-ci` cron integrates it once the hold ends.
   */
  heldUntil?: Date
}

export const describeIntegration = (integrated: Integrated) => ({
  ...(integrated.error ? { integrationError: integrated.error } : {}),
  ...(integrated.mergedSha ? { mergedSha: integrated.mergedSha } : {}),
  ...(integrated.developSha ? { developSha: integrated.developSha } : {}),
  ...(integrated.developError ? { developError: integrated.developError } : {}),
  ...(integrated.developPullRequest ? { developPullRequest: integrated.developPullRequest } : {}),
  ...(integrated.awaitingChecks ? { awaitingChecks: integrated.awaitingChecks } : {}),
  ...(integrated.developAutoMerge ? { developAutoMerge: integrated.developAutoMerge } : {}),
  ...(integrated.developAutoMergeError
    ? { developAutoMergeError: integrated.developAutoMergeError }
    : {}),
  ...(integrated.heldUntil ? { heldUntil: integrated.heldUntil.toISOString() } : {}),
})

export const describeDelivery = (handed: Handed) =>
  'tag' in handed
    ? { preRelease: handed.tag, preReleaseUrl: handed.url }
    : { preReleaseError: handed.error }

/**
 * A protected pre-release branch only takes a pull request, so the factory opens one from the integration
 * branch, or finds the one already open. It is one standing pull request: later integrations add to it.
 * Failing to open it is not an error: the work is integrated either way.
 */
async function proposePreRelease(
  api: GithubApi,
  repository: string,
  token: string,
  from: string,
): Promise<string | undefined> {
  try {
    return (
      await api.openPullRequest(repository, token, {
        head: from,
        base: PRE_RELEASE_BRANCH,
        title: `Pre-release: ${from} into ${PRE_RELEASE_BRANCH}`,
        body: `${PRE_RELEASE_BRANCH} accepts changes only through a pull request, so the factory could not advance it. Merging this pull request publishes what has been integrated into ${from}.`,
      })
    ).url
  } catch {
    return undefined
  }
}

/**
 * What follows a merge into the integration branch, however it was made: the pre-release branch advances to
 * include it, or, when GitHub will not let the factory write there, the promotion pull request is opened and
 * GitHub merges it through auto-merge, pinned to the head the factory saw, once the required checks pass.
 */
export async function advancePreRelease(
  deps: PromotionDeps & { api: GithubApi },
  input: { repository: string; token: string; integration: string; mergedSha: string },
): Promise<Advanced> {
  const { api } = deps
  try {
    const develop = await api.mergeBranch(
      input.repository,
      input.token,
      PRE_RELEASE_BRANCH,
      input.mergedSha,
    )
    return { developSha: develop.sha }
  } catch (error) {
    const developPullRequest = await proposePreRelease(
      api,
      input.repository,
      input.token,
      input.integration,
    )
    return {
      developError: message(error),
      developPullRequest,
      ...(developPullRequest ? await pinPromotion(deps, input) : {}),
    }
  }
}

/**
 * What the release mode says to do once a commit is delivered and approved. `trial` records what an agent
 * would have released; `auto` releases it, and records why when that is refused, unless the same head was
 * already refused for the same cause (`ReleaseAlreadyRefused`). It returns the tag of a release that was made.
 */
export async function releaseByMode(
  deps: { db: Database; github: GithubApp; api: GithubApi },
  input: { taskId: number; sha: string; mode: ReleaseMode | undefined; actor: string },
): Promise<string | undefined> {
  const { taskId, sha, actor } = input
  const record = (note: string) =>
    deps.db.insert(decision).values({ taskId, kind: 'would_release', sha, note })
  if (input.mode === 'trial') {
    await record(`${actor}: checks green and the review approved`)
    return undefined
  }
  if (input.mode !== 'auto') return undefined
  try {
    return (await release(deps, taskId, { bump: 'patch', actor })).tag
  } catch (error) {
    // The same refusal of the same head is on record already: logged, not recorded twice.
    if (error instanceof ReleaseAlreadyRefused) {
      console.log(
        JSON.stringify({ event: 'release_already_refused', taskId, reason: error.message }),
      )
      return undefined
    }
    await record(`an automatic release was refused: ${message(error)}`)
    return undefined
  }
}

// Every factory writer of the integration branch, including requests that
// authorize GitHub to merge later, takes this lock before the remote write.
// A task row lock alone cannot exclude another task in the same repository.
export async function lockIntegration(tx: Pick<Database, 'execute'>, repository: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${'integration:' + repository.toLowerCase()}))`,
  )
}

export function withIntegrationLock<T>(db: Database, repository: string, write: () => Promise<T>) {
  return db.transaction(async (tx) => {
    await lockIntegration(tx, repository)
    return write()
  })
}

export type EvaluatedBase = { branch: string; sha: string }

export class StaleEvaluation extends Error {
  constructor(reason = 'The evaluated approval, work branch or integration base changed') {
    super(reason)
  }
}

export class ReplacedApproval extends Error {}

/** What integrating approved work needs, given explicitly: none of it lives in a sandbox. */
export type ApprovedWork = {
  approvalEventId?: number
  evaluatedBase?: EvaluatedBase
  db: Database
  api: GithubApi
  taskId: number
  repository: string
  token: string
  /** The task's branch, `factory/<issue>`, deleted once its pull request is merged. */
  branch: string
  /** Where the pull request goes: the repository's integration branch. */
  integration: string
  /** The squash title, which a draft also gets back when it is marked ready. */
  title: string
}

/**
 * Integrates the approved work: the pull request is merged into the integration branch, pinned to the
 * commit that was verified and reviewed, and the pre-release branch then advances to include it. Nobody
 * is asked, because the checks and the review are the decision. A merge GitHub refuses (a conflict, a
 * protected branch) leaves the pull request open for a person and does not fail the task.
 *
 * An integration branch that requires status checks gets the repository's own CI first: GitHub merges
 * the pull request through auto-merge once they pass, pinned to the same commit, and the
 * `integrate-after-ci` cron does the rest. When GitHub refuses auto-merge because the checks already
 * passed (the pull request is clean), it is merged at once like one with no required checks. When it
 * refuses because the pull request is a draft, the pull request is marked ready and asked once more. Any
 * other refusal fails the merge, with what to set.
 *
 * The pull request may be the draft a handoff left, when a person asked for changes and the new run was
 * approved. A draft is marked ready for review first, with its title restored, on either path: GitHub
 * merges no draft. One that is not a draft gets no call.
 *
 * A pull request that does not go into the integration branch, or does not come from the repository itself, is
 * refused before anything touches it: it stays open for a person, with the reason.
 */
export async function integrate(
  work: ApprovedWork,
  sha: string,
  opened: OpenedPullRequest,
): Promise<Integrated> {
  const { db, api, repository, token, title } = work
  const mismatch = pullRequestMismatch(opened, { repository, base: work.integration })
  if (mismatch) return { error: mismatch }
  const markReady = (to: string) => api.markReadyForReview(repository, token, opened.number, to)
  const restored = titleToRestore(opened, title)
  if (restored !== undefined) await markReady(restored)
  const heldUntil = await integrationHeldUntil(db, repository, new Date(), work.taskId)
  if (heldUntil) return { heldUntil }
  const required = await api.requiredChecks(repository, token, work.integration)
  const refusal = selfCiRefusal(repository, required)
  if (refusal) return { error: refusal }
  // GitHub pins only the work head. Keep the decision on the host so the
  // integration base can be checked again after CI or a promotion hold.
  if (work.evaluatedBase && required.length) return { awaitingChecks: required }
  const pull = { repo: repository, token, number: opened.number, sha }
  if (
    required.length > 0 &&
    (await withIntegrationLock(db, repository, () =>
      autoMergeOrMergeable(api, pull, () => markReady(title)),
    )) === 'waiting'
  ) {
    return { awaitingChecks: required }
  }
  const merged = await mergeRecorded(work, opened.number, sha)
  if ('error' in merged) return merged
  await api.deleteBranch(repository, token, work.branch).catch((error: unknown) => {
    // GitHub failing is the environment's and surfaces; any other cleanup failure is left alone.
    if (isGithubFailing(error)) throw error
  })
  const advanced = await advancePreRelease(
    { api, db },
    { repository, token, integration: work.integration, mergedSha: merged.sha },
  )
  return { mergedSha: merged.sha, ...advanced }
}

/**
 * Merges the pull request and records its merge commit on the task under the task's row lock, so a relabel or a
 * cancel that comes in meanwhile waits for `mergedSha` (#1044): `startOverOnLabel` locks the same row, and a task
 * whose work is in the integration branch is never started over. The lock covers the final approval check and the merge call.
 */
export async function mergeRecorded(
  work: ApprovedWork,
  number: number,
  sha: string,
  waiting = false,
): Promise<{ sha: string } | { error: string }> {
  const { repository, token, title } = work
  return work.db.transaction(async (tx) => {
    const [row] = await tx.select().from(task).where(eq(task.id, work.taskId)).for('update')
    await lockIntegration(tx, repository)
    const base = work.evaluatedBase
    if (base) {
      const [approval] = await tx
        .select({ id: stageEvent.id })
        .from(stageEvent)
        .where(
          and(eq(stageEvent.taskId, work.taskId), eq(stageEvent.stage, waiting ? 'done' : 'merge')),
        )
        .orderBy(desc(stageEvent.id))
        .limit(1)
      if (!approval || approval.id !== work.approvalEventId) throw new ReplacedApproval()
      if (
        !row ||
        row.headSha !== sha ||
        (waiting ? row.stage !== 'done' || row.awaitingCiSha !== sha : row.stage !== 'pr')
      )
        throw new StaleEvaluation()
      // A previously armed auto-merge runs outside our transaction. Check
      // before reading the head so a merge that already finished is seen too.
      for (const open of await work.api.openPullRequestsInto(repository, token, base.branch)) {
        if ((await work.api.readPullRequest(repository, token, open.number)).autoMerge)
          throw new StaleEvaluation('An outstanding auto-merge can change the evaluated base')
      }
      const pull = await work.api.findPullRequest(repository, token, work.branch, base.branch)
      if (
        !pull ||
        pull.number !== number ||
        pull.state !== 'open' ||
        pull.headSha !== sha ||
        pullRequestMismatch(pull, { repository, base: base.branch }) ||
        !base.sha ||
        (await work.api.branchHead(repository, token, base.branch)) !== base.sha
      )
        throw new StaleEvaluation()
      // Keep the owner's branch choice stable through the GitHub write.
      const [config] = await tx
        .select({ baseBranch: repositories.baseBranch })
        .from(repositories)
        .where(sql`lower(${repositories.fullName}) = lower(${repository})`)
        .for('share')
      if (integrationBranch(config ?? {}) !== base.branch) throw new StaleEvaluation()
    }
    let merged: { sha: string }
    try {
      merged = await work.api.mergePullRequest(repository, token, number, sha, {
        method: 'squash',
        title,
        ...(base ? { evaluated: true } : {}),
      })
    } catch (error) {
      // GitHub failing is the environment's: the merge fails and repeats, it is not an integration refusal.
      if (isGithubFailing(error)) throw error
      if (base) throw new StaleEvaluation('GitHub refused the evaluated merge: ' + message(error))
      return { error: message(error) }
    }
    await tx.update(task).set({ mergedSha: merged.sha }).where(eq(task.id, work.taskId))
    return merged
  })
}

/**
 * The pre-release of delivered work (`createPreRelease`), tagged on the pre-release branch once the work is
 * integrated. A refusal is what was handed, never a failure; GitHub failing surfaces, so the work repeats.
 */
export async function deliverPreRelease(
  deps: { db: Database; api: GithubApi },
  input: Omit<Parameters<typeof createPreRelease>[1], 'tagSha'>,
  integrated?: Integrated,
): Promise<Handed> {
  try {
    return await createPreRelease(deps, {
      ...input,
      tagSha:
        integrated && 'mergedSha' in integrated
          ? (integrated.developSha ?? integrated.mergedSha)
          : undefined,
    })
  } catch (error) {
    // GitHub failing is the environment's: the work fails and repeats, it is not a delivery refusal.
    if (isGithubFailing(error)) throw error
    return { error: message(error) }
  }
}
