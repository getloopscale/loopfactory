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
  tagSnapshot?(): Promise<ReadonlyMap<string, string>>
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
  // A later gate must not put a missing earlier publication out of scope.
  const earliest = baseline ?? published.at(-1)?.publishedAt
  if (current && !published.length) facts.current = current
  const passed = new Map(
    rows.filter((r) => r.outcome === 'gate_passed').map((r) => [r.tag, r.commitTarget]),
  )
  // A checkpoint can rule out immutable ancestry, but a deferred ref may
  // already have recovered. Recheck those above a prospective winner.
  const diverged = new Set(resolution?.diverged)
  const deferred = new Set(resolution?.deferred)
  const skipped = new Set(resolution?.skipped)
  // Remember negative rechecks only for the duration of this sweep. The
  // winner always needs a fresh tag and ancestry read, even on resumption.
  const rechecked = new Map(resolution?.rechecked)
  const revalidated = new Map(resolution?.revalidated)
  const budget = 6
  let listing: Promise<ReadonlyMap<string, string> | undefined> | undefined
  function snapshot() {
    // A failed listing leaves individual reads available within the budget.
    return (listing ??= source.tagSnapshot?.().catch((error) => {
      if (error instanceof RateLimited) throw error
      return undefined
    }))
  }
  async function candidate(tag: string, tested: string): Promise<Candidate | undefined> {
    const commit = await resolveTag(source, repository, tag)
    if (!commit || commit === env.served) {
      if (commit === undefined) facts.unresolved = { tag, newerCount: 0 }
      deferred.add(tag)
      return
    }
    let holds: boolean | null = null
    if (env.served && tested === commit) {
      try {
        holds = await source.contains(repository, commit, env.served)
      } catch (error) {
        if (error instanceof RateLimited) throw error
      }
    }
    if (env.served) facts.publicationBaseline = earliest
    if (holds === false) diverged.add(tested)
    else if (!holds) deferred.add(tag)
    return { tag, commit, checked: true, passed: tested, attempted: false, holds }
  }
  try {
    let remaining = budget
    let exhausted = false
    const newer: string[] = []
    for (const { tag } of published) {
      const tested = passed.get(tag)
      if (!tested || tested === env.served || diverged.has(tested)) continue
      if (deferred.has(tag)) {
        newer.push(tag)
        continue
      }
      if (remaining === 0) {
        exhausted = true
        break
      }
      remaining--
      const found = await candidate(tag, tested)
      if (!found) continue
      if (!found.holds || !env.served) {
        releases.push(found)
        if (!env.served) break
        continue
      }
      // One listing avoids an unbounded sequence of reads for absent or
      // moved tags. Only live matches need another ancestry check.
      const live = newer.length > budget ? await snapshot() : undefined
      let checks = budget
      let winner = found
      for (const name of newer) {
        const gated = passed.get(name)!
        if (diverged.has(gated)) continue
        if (live && live.get(name) !== gated) {
          rechecked.delete(name)
          continue
        }
        if (rechecked.has(name) && (!live || rechecked.get(name) === gated)) continue
        if (checks === 0) {
          exhausted = true
          facts.unresolved = { tag: name, newerCount: 0 }
          break
        }
        checks--
        const recovered = await candidate(name, gated)
        if (recovered?.holds) {
          winner = recovered
          break
        }
        rechecked.set(name, live?.get(name) ?? recovered?.commit ?? null)
      }
      if (!exhausted) releases.unshift(winner)
      break
    }
    if (!complete || (env.mode === 'auto' && releases.some((r) => r.holds))) {
      if (!exhausted) {
        deferred.clear()
        rechecked.clear()
      }
      return facts
    }
    // An independent allowance keeps a long list of ineligible passed
    // gates from consuming the budget for new publications.
    // Resume only an interrupted scan. After reaching a gate or the end,
    // retry missing earlier tags before accepting any later publication.
    const live = skipped.size && source.tagSnapshot ? await snapshot() : undefined
    let pendingBudget = 8
    let retryBudget = 8
    for (const { tag, publishedAt } of published.slice().reverse()) {
      if (passed.has(tag)) continue
      if (skipped.has(tag)) {
        if (!source.tagSnapshot) continue
        if (live && (!live.has(tag) || live.get(tag) === env.served)) {
          revalidated.delete(tag)
          continue
        }
        if (revalidated.has(tag) && (!live || revalidated.get(tag) === live.get(tag))) continue
        if (retryBudget === 0) break
        retryBudget--
      } else {
        if (pendingBudget === 0) break
        pendingBudget--
      }
      const commit = await resolveTag(source, repository, tag)
      if (commit === null || commit === env.served) {
        if (commit && !baseline)
          facts.current = { tag, commit, publishedAt: earliest ?? publishedAt }
        if (skipped.has(tag)) revalidated.set(tag, live?.get(tag) ?? null)
        skipped.add(tag)
        continue
      }
      skipped.clear()
      revalidated.clear()
      if (env.served) facts.publicationBaseline = earliest
      if (!commit) facts.unresolved = { tag, newerCount: 0 }
      else releases.push({ tag, commit, checked: false, attempted: false, holds: null })
      break
    }
    if (published.every((r) => passed.has(r.tag) || skipped.has(r.tag))) {
      skipped.clear()
      revalidated.clear()
    }
    if (!exhausted) {
      deferred.clear()
      rechecked.clear()
    }
    return facts
  } finally {
    if (resolution && saveResolution) {
      resolution.diverged = [...diverged]
      resolution.deferred = [...deferred]
      resolution.skipped = [...skipped]
      resolution.rechecked = [...rechecked]
      resolution.revalidated = [...revalidated]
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
