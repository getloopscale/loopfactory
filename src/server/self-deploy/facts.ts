import { and, desc, eq, inArray } from 'drizzle-orm'

import type { Database } from '../db'
import { releaseCheckRound, selfDeployAttempt, task } from '../db/schema'
import type { ReleaseSource } from '../release-check/facts'

import { BUSY_STAGES, ENDED_OUTCOMES, type DeployFacts, type SelfDeployMode } from './decide'

/** Reads what `decide.ts` decides over, and decides nothing. */

/** A pre-release tag of the factory (`pre/...`) is never a release, even when published as one. */
const PRE_RELEASE_TAG = /^pre\//

export type DeploySource = ReleaseSource & {
  /** Whether `ancestor` is in the history of `descendant`. */
  contains(repository: string, descendant: string, ancestor: string): Promise<boolean>
}

/**
 * The newest release of `repository`, its round, what production serves and whether that already holds it, the
 * busy tasks and the attempts already recorded. A read of GitHub that fails fails the pass, but one of whether the
 * served commit holds the release is a fact that was not read (`null`), which the decision blocks on.
 */
export async function deployFacts(
  db: Database,
  source: DeploySource,
  repository: string,
  env: { mode: SelfDeployMode; served: string | null },
): Promise<DeployFacts> {
  const deploying = await db
    .select({ id: selfDeployAttempt.id })
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.outcome, 'deploying'))
    .limit(1)
  const busy = await db
    .select({ id: task.id })
    .from(task)
    .where(inArray(task.stage, [...BUSY_STAGES]))
    .orderBy(task.id)
  const base = {
    mode: env.mode,
    served: env.served,
    busyTasks: busy.map((row) => row.id),
    deploying: deploying.length > 0,
  }
  const newest = (await source.releases(repository))
    .filter((release) => !PRE_RELEASE_TAG.test(release.tag))
    .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
    .at(0)
  if (!newest)
    return { ...base, release: null, round: null, servedHoldsRelease: null, attempted: false }
  const commit = await source.commitOf(repository, newest.tag)
  const [round] = await db
    .select({ state: releaseCheckRound.state })
    .from(releaseCheckRound)
    .where(and(eq(releaseCheckRound.repository, repository), eq(releaseCheckRound.tag, newest.tag)))
  const ended = await db
    .select({ id: selfDeployAttempt.id })
    .from(selfDeployAttempt)
    .where(
      and(
        eq(selfDeployAttempt.tag, newest.tag),
        inArray(selfDeployAttempt.outcome, [...ENDED_OUTCOMES]),
      ),
    )
    .limit(1)
  let servedHoldsRelease: boolean | null = null
  if (env.served && env.served !== commit) {
    try {
      servedHoldsRelease = await source.contains(repository, env.served, commit)
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'self_deploy_ancestry_unread',
          tag: newest.tag,
          error: String(error),
        }),
      )
    }
  }
  return {
    ...base,
    release: { tag: newest.tag, commit },
    round: round?.state ?? null,
    servedHoldsRelease,
    attempted: ended.length > 0,
  }
}

/** The newest row recorded for a tag, which a decision that deployed nothing is not repeated over. */
export async function newestAttempt(db: Database, tag: string) {
  const [row] = await db
    .select()
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.tag, tag))
    .orderBy(desc(selfDeployAttempt.id))
    .limit(1)
  return row
}
