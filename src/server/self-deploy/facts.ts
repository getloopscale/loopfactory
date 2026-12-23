import { desc, eq } from 'drizzle-orm'
import { MissingCommit } from '../github/pulls'
import { RateLimited } from '../github/rate-limit'
import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'
import { discover, type Publication } from './discovery'
import { ENDED_OUTCOMES, type DeployFacts, type SelfDeployMode, type Candidate } from './decide'

export type DeploySource = {
  releases(
    repository: string,
    page: number,
  ): Promise<Publication[] | { releases: Publication[]; more: boolean }>
  commitOf(repository: string, tag: string): Promise<string>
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
  // A tag is mutable. Keep the initial publication window even if its first tag
  // vanishes, or a later publication happens to point at the served commit.
  const baseline = rows.find((r) => r.publicationBaseline)?.publicationBaseline
  const finished = new Set(
    rows
      .filter(
        (r) =>
          r.outcome === 'gate_failed' ||
          r.outcome === 'current' ||
          ENDED_OUTCOMES.includes(r.outcome),
      )
      .map((r) => r.tag),
  )
  const { window: published, complete } = await discover(
    db,
    source,
    repository,
    env.served,
    baseline,
    finished,
  )
  const passed = new Map(
    rows.filter((r) => r.outcome === 'gate_passed').map((r) => [r.tag, r.commitTarget]),
  )
  // Only a passed gate can deploy. Stop at the newest eligible commit, then
  // resolve just the first outstanding gate in publication order.
  for (const { tag, publishedAt } of published.filter((r) => passed.has(r.tag))) {
    const commit = await resolveTag(source, repository, tag)
    if (commit === null || commit === env.served) continue
    const tested = passed.get(tag)!
    if (!commit) {
      facts.unresolved = { tag, newerCount: 0 }
      continue
    }
    let holds: boolean | null = null
    if (env.served && tested === commit) {
      try {
        holds = await source.contains(repository, commit, env.served)
      } catch (error) {
        if (error instanceof RateLimited) throw error
      }
    }
    releases.push({ tag, commit, checked: true, passed: tested, attempted: false, holds })
    if (env.served) facts.publicationBaseline = baseline ?? publishedAt
    if (holds || !env.served) break
  }
  if (!complete || (env.mode === 'auto' && releases.some((r) => r.holds))) return facts
  for (const { tag, publishedAt } of published.reverse()) {
    if (passed.has(tag)) continue
    const commit = await resolveTag(source, repository, tag)
    if (commit === null) continue
    if (commit === env.served) {
      if (!baseline) facts.current = { tag, commit, publishedAt }
      continue
    }
    if (env.served) facts.publicationBaseline = baseline ?? publishedAt
    if (!commit) facts.unresolved = { tag, newerCount: 0 }
    else releases.push({ tag, commit, checked: false, attempted: false, holds: null })
    break
  }
  return facts
}

/** Only a confirmed missing tag may be skipped. An unreadable tag waits for another pass. */
async function resolveTag(source: DeploySource, repository: string, tag: string) {
  try {
    return await source.commitOf(repository, tag)
  } catch (error) {
    if (error instanceof RateLimited) throw error
    return error instanceof MissingCommit ? null : undefined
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
