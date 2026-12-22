import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'

import type { Database } from '../db'
import { ROUND_STATES } from '../dogfood/decide'
import { selfDeploy, task } from '../db/schema'

import type { NewSelfDeployRow, SelfDeployRow, SelfDeployStore } from './apply'
import {
  ATTEMPTS,
  BUSY_STAGES,
  type ReleaseFact,
  type SelfDeployFacts,
  type SelfDeployOutcome,
} from './decide'
import { releasesQuery } from './deploy'

/** Reads what `decide.ts` decides over, and decides nothing. */

/** How many of the newest releases are read: only the newest counts, the others name what it supersedes. */
const RELEASES_READ = 20

/** Runs git in the production checkout: the exit code and what it printed. */
export type Git = (args: string[]) => Promise<{ code: number; stdout: string }>

/**
 * Whether `served` is an ancestor of `sha`, as git says in the production checkout. A commit the checkout lacks is
 * fetched with its tag first; null when git still cannot tell.
 */
export async function isAncestor(
  git: Git,
  remote: string,
  served: string,
  release: { tag: string; sha: string },
): Promise<boolean | null> {
  const has = async () => (await git(['cat-file', '-e', `${release.sha}^{commit}`])).code === 0
  if (!(await has())) {
    await git(['fetch', '--force', remote, `refs/tags/${release.tag}:refs/tags/${release.tag}`])
    if (!(await has())) return null
  }
  const { code } = await git(['merge-base', '--is-ancestor', served, release.sha])
  return code === 0 ? true : code === 1 ? false : null
}

export async function selfDeployFacts(
  db: Database,
  repository: string,
  env: { served: string | null; git: Git; remote: string },
): Promise<SelfDeployFacts> {
  // One query with the unit's (`releasesQuery`): grouped by tag before the limit, so a release delivered again
  // late never looks newer than it is, however many deliveries came between.
  const { rows } = await db.execute<{ tag: string; sha: string; state: string; round_sha: string }>(
    sql.raw(releasesQuery(repository, RELEASES_READ)),
  )
  const releases: ReleaseFact[] = rows.map((r) => ({
    tag: r.tag,
    sha: r.sha,
    round: ROUND_STATES.find((state) => state === r.state) ?? null,
    ...(r.round_sha && r.round_sha !== r.sha ? { roundSha: r.round_sha } : {}),
  }))

  const servedIsAncestorOf: Record<string, boolean | null> = {}
  // Only the newest release can be deployed, so only its order against production is asked.
  const passed = releases[0]?.round === 'passed' ? releases[0] : undefined
  if (passed && env.served && env.served !== passed.sha)
    servedIsAncestorOf[passed.sha] = await isAncestor(
      env.git,
      env.remote,
      env.served,
      passed,
    ).catch(() => null)

  const attempts = await db
    .select({ tag: selfDeploy.tag, outcome: selfDeploy.outcome, endedAt: selfDeploy.endedAt })
    .from(selfDeploy)
    .where(and(eq(selfDeploy.mode, 'auto'), inArray(selfDeploy.outcome, [...ATTEMPTS])))
    .orderBy(desc(selfDeploy.id))
  const attempted: Record<string, SelfDeployOutcome> = {}
  for (const a of attempts) if (a.tag && !(a.tag in attempted)) attempted[a.tag] = a.outcome
  const open = attempts.find((a) => a.outcome === 'started' && a.endedAt === null)

  const busy = await db
    .select({ taskId: task.id, stage: task.stage })
    .from(task)
    .where(inArray(task.stage, [...BUSY_STAGES]))

  return {
    releases,
    served: env.served,
    servedIsAncestorOf,
    attempted,
    inFlight: open?.tag ? { tag: open.tag } : null,
    busy,
  }
}

const asRow = (r: typeof selfDeploy.$inferSelect): SelfDeployRow => r as SelfDeployRow

/** The `self_deploy` rows, for `apply.ts`. */
export function selfDeployStore(db: Database): SelfDeployStore {
  return {
    async latest() {
      const [row] = await db.select().from(selfDeploy).orderBy(desc(selfDeploy.id)).limit(1)
      return row ? asRow(row) : undefined
    },
    async started() {
      const rows = await db
        .select()
        .from(selfDeploy)
        .where(and(eq(selfDeploy.outcome, 'started'), isNull(selfDeploy.endedAt)))
      return rows.map(asRow)
    },
    async insert(row: NewSelfDeployRow) {
      const [inserted] = await db
        .insert(selfDeploy)
        .values(row)
        .onConflictDoNothing()
        .returning({ id: selfDeploy.id })
      return inserted?.id
    },
    async end(id, result, at) {
      await db
        .update(selfDeploy)
        .set({
          outcome: result.outcome,
          afterSha: result.after,
          reason: result.reason,
          endedAt: at,
        })
        .where(eq(selfDeploy.id, id))
    },
  }
}
