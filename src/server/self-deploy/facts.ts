import { desc, eq } from 'drizzle-orm'
import { RateLimited } from '../github/rate-limit'
import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'
import type { ReleaseSource } from '../release-check/facts'
import { ENDED_OUTCOMES, type DeployFacts, type SelfDeployMode, type Candidate } from './decide'

export type DeploySource = ReleaseSource & {
  contains(repository: string, descendant: string, ancestor: string): Promise<boolean>
}

export async function deployFacts(
  db: Database,
  source: DeploySource,
  repository: string,
  env: { mode: SelfDeployMode; served: string | null },
): Promise<DeployFacts> {
  const rows = await db
    .select({
      id: selfDeployAttempt.id,
      tag: selfDeployAttempt.tag,
      commitTarget: selfDeployAttempt.commitTarget,
      outcome: selfDeployAttempt.outcome,
    })
    .from(selfDeployAttempt)
    .orderBy(desc(selfDeployAttempt.id))
  const releases: Candidate[] = []
  const facts = {
    mode: env.mode,
    served: env.served,
    releases,
    lastId: rows[0]?.id ?? 0,
    deploying: rows.some((r) => r.outcome === 'deploying'),
    gating: rows.some((r) => r.outcome === 'gating'),
  }
  if (facts.deploying || facts.gating) return facts
  const published = (await source.releases(repository))
    .filter((r) => !r.tag.startsWith('pre/'))
    .sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        b.tag.localeCompare(a.tag, 'en', { numeric: true }),
    )
  // On first activation walk back to the served tag (or a release already contained in it).
  // An earlier gate is a durable boundary for subsequent scans.
  const firstGate = [...rows]
    .reverse()
    .find((r) => r.outcome === 'gate_passed' || r.outcome === 'gate_failed')
  for (const { tag } of published) {
    const commit = await source.commitOf(repository, tag)
    if (commit === env.served) break
    const attempts = rows.filter((r) => r.tag === tag)
    const gate = attempts.find((r) => r.outcome === 'gate_passed' || r.outcome === 'gate_failed')
    const attempted = attempts.some((r) => ENDED_OUTCOMES.includes(r.outcome))
    const passed = gate?.outcome === 'gate_passed' ? gate.commitTarget : undefined
    let holds: boolean | null = null
    if (env.served && !attempted && (!gate || passed === commit)) {
      try {
        holds = await source.contains(repository, commit, env.served)
        if (
          !holds &&
          !gate &&
          !firstGate &&
          (await source.contains(repository, env.served, commit))
        )
          break
      } catch (error) {
        if (error instanceof RateLimited) throw error
        holds = null
      }
    }
    releases.push({ tag, commit, checked: !!gate, passed, attempted, holds })
    if (!env.served || tag === firstGate?.tag) break
  }
  return facts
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
