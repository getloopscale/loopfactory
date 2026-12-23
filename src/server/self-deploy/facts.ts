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
  const {
    window: published,
    complete,
    resolution,
    saveResolution,
    current,
  } = await discover(db, source, repository, env.served, baseline, finished)
  if (current && !published.length) facts.current = current
  const passed = new Map(
    rows.filter((r) => r.outcome === 'gate_passed').map((r) => [r.tag, r.commitTarget]),
  )
  // Only a negative comparison between immutable commits survives a sweep.
  // A missing or moved passing tag can recover. Revisit it after reaching
  // the first eligible release or the end of this sweep.
  const diverged = new Set(resolution?.diverged)
  const deferred = new Set(resolution?.deferred)
  const skipped = new Set(resolution?.skipped)
  try {
    let remaining = 6
    let exhausted = false
    for (const { tag, publishedAt } of published) {
      const tested = passed.get(tag)
      if (!tested || tested === env.served || diverged.has(tested) || deferred.has(tag)) continue
      if (remaining === 0) {
        exhausted = true
        break
      }
      remaining--
      const commit = await resolveTag(source, repository, tag)
      if (!commit || commit === env.served) {
        if (commit === undefined) facts.unresolved = { tag, newerCount: 0 }
        deferred.add(tag)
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
      if (holds === false) diverged.add(tested)
      else deferred.add(tag)
    }
    if (!complete || (env.mode === 'auto' && releases.some((r) => r.holds))) {
      if (!exhausted) deferred.clear()
      return facts
    }
    // An independent allowance keeps a long list of ineligible passed
    // gates from consuming the budget for new publications.
    if (published.every((r) => passed.has(r.tag) || skipped.has(r.tag))) skipped.clear()
    remaining = 8
    for (const { tag, publishedAt } of published.slice().reverse()) {
      if (passed.has(tag) || skipped.has(tag)) continue
      if (remaining === 0) break
      remaining--
      const commit = await resolveTag(source, repository, tag)
      if (commit === null || commit === env.served) {
        if (commit && !baseline) facts.current = { tag, commit, publishedAt }
        skipped.add(tag)
        continue
      }
      if (env.served) facts.publicationBaseline = baseline ?? publishedAt
      if (!commit) facts.unresolved = { tag, newerCount: 0 }
      else releases.push({ tag, commit, checked: false, attempted: false, holds: null })
      break
    }
    if (!exhausted) deferred.clear()
    return facts
  } finally {
    if (resolution && saveResolution) {
      resolution.diverged = [...diverged]
      resolution.deferred = [...deferred]
      resolution.skipped = [...skipped]
      await saveResolution()
    }
  }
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
