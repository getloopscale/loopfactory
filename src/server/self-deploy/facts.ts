import { asc, desc, eq, inArray } from 'drizzle-orm'
import type { Database } from '../db'
import { repository, selfDeployAttempt, task } from '../db/schema'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import { BUSY_STAGES, ENDED_OUTCOMES, type DeployFacts, type SelfDeployMode } from './decide'
import type { Version } from './tags'

export type DeploySource = {
  tags(): Promise<Version[]>
  contains(repository: string, descendant: string, ancestor: string): Promise<boolean>
}

export async function deployFacts(
  db: Database,
  source: DeploySource,
  repository: string,
  env: { mode: SelfDeployMode; served: string | null; servedError?: string },
  now: Date = new Date(),
): Promise<DeployFacts> {
  const { mode, served } = env
  if (!served || !/^[0-9a-f]{40}$/.test(served))
    throw new Error(env.servedError ?? 'Production did not report its served commit')
  const versions = await source.tags()
  const rows = await db
    .select()
    .from(selfDeployAttempt)
    .where(
      inArray(
        selfDeployAttempt.tag,
        versions.map((v) => v.tag),
      ),
    )
    .orderBy(desc(selfDeployAttempt.id))
  const releases: DeployFacts['releases'] = []
  for (const version of versions) {
    const matching = rows.filter(
      (row) => row.tag === version.tag && row.commitTarget === version.commit,
    )
    const gateRow = matching.find(
      (row) => row.outcome === 'gate_passed' || row.outcome === 'gate_failed',
    )
    const outcome = gateRow?.outcome
    const gate = outcome === 'gate_passed' || outcome === 'gate_failed' ? outcome : undefined
    const attempted = matching.some((row) => ENDED_OUTCOMES.includes(row.outcome))
    const holdsServed =
      version.commit !== served &&
      !attempted &&
      gate !== 'gate_failed' &&
      (await source.contains(repository, version.commit, served))
    releases.push({
      ...version,
      gate,
      attempted,
      holdsServed,
      ...(gate === 'gate_passed' && gateRow ? { passedAt: gateRow.createdAt } : {}),
    })
  }
  const busy = await db
    .select({ id: task.id, stage: task.stage })
    .from(task)
    .where(inArray(task.stage, [...BUSY_STAGES]))
    .orderBy(asc(task.id))
  return { mode, served, releases, busy, now, waitLimitMs: await waitLimitMs(db) }
}

/** The longest run limit of any enabled repository (#1933): a deploy waits for busy runs at most this long. */
export async function waitLimitMs(db: Database): Promise<number> {
  const rows = await db
    .select({ minutes: repository.runLimitMinutes })
    .from(repository)
    .where(eq(repository.enabled, true))
  const limits = rows.map((r) => (r.minutes ? r.minutes * 60_000 : DEFAULT_TIMEOUTS.sandboxMs))
  return limits.length ? Math.max(...limits) : DEFAULT_TIMEOUTS.sandboxMs
}
