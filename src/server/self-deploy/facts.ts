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
      publicationBaseline: selfDeployAttempt.publicationBaseline,
      tag: selfDeployAttempt.tag,
      commitTarget: selfDeployAttempt.commitTarget,
      outcome: selfDeployAttempt.outcome,
    })
    .from(selfDeployAttempt)
    .orderBy(desc(selfDeployAttempt.id))
  const releases: Candidate[] = []
  const facts: DeployFacts = {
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
  // A tag is mutable. Keep the initial publication window even if its first tag
  // vanishes, or a later publication happens to point at the served commit.
  const baseline = rows.find((r) => r.publicationBaseline)?.publicationBaseline
  const known = new Set(
    rows
      .filter((r) => r.outcome === 'gate_passed' || r.outcome === 'gate_failed')
      .map((r) => r.tag),
  )
  let remainingKnown = published.filter((r) => known.has(r.tag)).length
  for (const { tag, publishedAt } of published) {
    if (baseline && publishedAt < baseline) break
    if (known.has(tag)) remainingKnown--
    const attempts = rows.filter((r) => r.tag === tag)
    const gate = attempts.find((r) => r.outcome === 'gate_passed' || r.outcome === 'gate_failed')
    if (gate?.outcome === 'gate_failed' || attempts.some((r) => ENDED_OUTCOMES.includes(r.outcome)))
      continue
    let commit: string
    try {
      commit = await source.commitOf(repository, tag)
    } catch (error) {
      if (error instanceof RateLimited) throw error
      console.warn(JSON.stringify({ event: 'self_deploy_tag_unresolved', tag }))
      facts.publicationBaseline = baseline ?? publishedAt
      continue
    }
    if (commit === env.served) continue
    const passed = gate?.commitTarget
    let holds: boolean | null = null
    if (env.served && (!gate || passed === commit)) {
      try {
        holds = await source.contains(repository, commit, env.served)
        // Only bootstrap uses a strict ancestor as the end of release history.
        if (
          !baseline &&
          !remainingKnown &&
          !gate &&
          !holds &&
          (await source.contains(repository, env.served, commit))
        )
          break
      } catch (error) {
        if (error instanceof RateLimited) throw error
        holds = null
      }
    }
    facts.publicationBaseline = baseline ?? publishedAt
    releases.push({ tag, commit, checked: !!gate, passed, attempted: false, holds })
    if (!env.served) break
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
