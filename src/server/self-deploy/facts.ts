import { desc, eq, inArray } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'
import type { GithubApi } from '../github/pulls'
import type { ReleaseSource } from '../release-check/facts'

import {
  deployable,
  ENDED_OUTCOMES,
  gateable,
  SELF_DEPLOY_WINDOW,
  type Candidate,
  type DeployFacts,
  type SelfDeployMode,
} from './decide'

/** Reads what `decide.ts` decides over, and decides nothing. Nothing it reads comes from an earlier pass's progress. */

/** A pre-release tag of the factory (`pre/...`) is never a release, even when published as one. */
const PRE_RELEASE_TAG = /^pre\//

export type DeploySource = ReleaseSource & {
  /** Whether `ancestor` is in the history of `descendant`. */
  contains(repository: string, descendant: string, ancestor: string): Promise<boolean>
}

/** The most pages of releases a pass reads to find its window before it gives up on the listing. */
export const WINDOW_PAGES = 10

/**
 * The source the cron reads: GitHub's releases page by page, until the pages hold `SELF_DEPLOY_WINDOW` releases
 * that are not pre-releases (drafts and pre-releases are dropped from each page) or the listing ends. A page that
 * cannot be read fails the listing, never a shorter window.
 */
export function githubDeploySource(
  api: Pick<GithubApi, 'releasePage' | 'commitOf' | 'contains'>,
  token: (repository: string) => Promise<string>,
): DeploySource {
  return {
    async releases(repository) {
      const access = await token(repository)
      const releases: { tag: string; publishedAt: Date }[] = []
      for (let page = 1; page <= WINDOW_PAGES; page++) {
        const batch = await api.releasePage(repository, access, page)
        releases.push(...batch.releases)
        const kept = releases.filter((r) => !PRE_RELEASE_TAG.test(r.tag))
        if (!batch.more || kept.length >= SELF_DEPLOY_WINDOW) return releases
      }
      throw new Error(`${WINDOW_PAGES} pages of releases held fewer than ${SELF_DEPLOY_WINDOW}`)
    },
    commitOf: async (repository, tag) => api.commitOf(repository, await token(repository), tag),
    contains: async (repository, descendant, ancestor) =>
      api.contains(repository, await token(repository), descendant, ancestor),
  }
}

/**
 * A read that failed: the pass records why and does nothing else. A refusal for the rate limit is one too: the
 * gate under `gated` has already recorded the budget, and the cron's `waitsForLimit` skips passes until the reset.
 */
class Unread extends Error {}
async function read<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Unread(`could not ${what}: ${detail}. The next pass reads again.`)
  }
}

/**
 * The newest `SELF_DEPLOY_WINDOW` releases of `repository` with the commit each tag points at now, the gates and
 * deploys recorded for those commits, and whether the releases the decision looks at hold the served commit: the
 * deploy candidates newest first and the gate candidates oldest first, each until one does.
 */
export async function deployFacts(
  db: Database,
  source: DeploySource,
  repository: string,
  env: { mode: SelfDeployMode; served: string | null },
): Promise<DeployFacts> {
  const [last] = await db
    .select({ id: selfDeployAttempt.id })
    .from(selfDeployAttempt)
    .orderBy(desc(selfDeployAttempt.id))
    .limit(1)
  const running = await db
    .select({ outcome: selfDeployAttempt.outcome })
    .from(selfDeployAttempt)
    .where(inArray(selfDeployAttempt.outcome, ['deploying', 'gating']))
  const facts: DeployFacts = {
    mode: env.mode,
    served: env.served,
    listed: false,
    releases: [],
    lastId: last?.id ?? 0,
    deploying: running.some((r) => r.outcome === 'deploying'),
    gating: running.some((r) => r.outcome === 'gating'),
  }
  if (facts.deploying || facts.gating) return facts
  const { served } = env
  if (!served) return { ...facts, unread: 'production does not say which commit it serves' }
  try {
    const published = (await read('list the releases', () => source.releases(repository)))
      .filter((r) => !PRE_RELEASE_TAG.test(r.tag))
      .sort(
        (a, b) =>
          b.publishedAt.getTime() - a.publishedAt.getTime() ||
          b.tag.localeCompare(a.tag, 'en', { numeric: true }),
      )
      .slice(0, SELF_DEPLOY_WINDOW)
    facts.listed = published.length > 0
    const window: { tag: string; commit: string }[] = []
    for (const { tag } of published) {
      const commit = await read(`read the commit of ${tag}`, () => source.commitOf(repository, tag))
      // A release on the served commit is no candidate, and publication order says nothing of ancestry: the
      // older ones are still read, and the comparisons decide.
      if (commit !== served) window.push({ tag, commit })
    }
    if (!window.length) return facts
    const rows = await db
      .select({
        tag: selfDeployAttempt.tag,
        commit: selfDeployAttempt.commitTarget,
        outcome: selfDeployAttempt.outcome,
      })
      .from(selfDeployAttempt)
      .where(
        inArray(
          selfDeployAttempt.tag,
          window.map((r) => r.tag),
        ),
      )
    facts.releases = window.map(({ tag, commit }): Candidate => {
      const of = rows.filter((r) => r.tag === tag)
      const at = of.filter((r) => r.commit === commit)
      const gate = at.some((r) => r.outcome === 'gate_failed')
        ? 'failed'
        : at.some((r) => r.outcome === 'gate_passed')
          ? 'passed'
          : null
      return {
        tag,
        commit,
        gate,
        moved: of.some((r) => r.outcome === 'gate_passed' && r.commit !== commit),
        attempted: at.some((r) => ENDED_OUTCOMES.includes(r.outcome)),
      }
    })
    const holds = new Map<string, boolean>()
    async function ask(candidate: Candidate, served: string) {
      const known = holds.get(candidate.commit)
      candidate.holds =
        known ??
        (await read(`compare ${candidate.tag} with the served commit`, () =>
          source.contains(repository, candidate.commit, served),
        ))
      holds.set(candidate.commit, candidate.holds)
      return candidate.holds
    }
    let chosen = false
    for (const candidate of deployable(facts.releases))
      if ((chosen = await ask(candidate, served))) break
    // A deploy needs no gate in this pass; a trial still gates the releases that wait.
    if (!chosen || env.mode !== 'auto')
      for (const candidate of gateable(facts.releases)) if (await ask(candidate, served)) break
    return facts
  } catch (error) {
    if (error instanceof Unread) return { ...facts, releases: [], unread: error.message }
    throw error
  }
}

export async function newestAttempt(db: Database, tag: string) {
  const [row] = await db
    .select()
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.tag, tag))
    .orderBy(desc(selfDeployAttempt.id))
    .limit(1)
  return row
}
