import { desc, eq } from 'drizzle-orm'
import { MissingCommit } from '../github/pulls'
import { RateLimited } from '../github/rate-limit'
import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'
import { discover, priorityBatch, type Publication } from './discovery'
import { ENDED_OUTCOMES, type DeployFacts, type SelfDeployMode, type Candidate } from './decide'

export type DeploySource = {
  releases(
    repository: string,
    page: number,
  ): Promise<Publication[] | { releases: Publication[]; more: boolean }>
  tagSnapshot?(): Promise<ReadonlyMap<string, string>>
  githubTags?(repository: string): Promise<ReadonlyMap<string, string>>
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
      .filter((r) => r.outcome === 'gate_failed' || ENDED_OUTCOMES.includes(r.outcome))
      .map((r) => r.tag),
  )
  const passed = new Map(
    rows.filter((r) => r.outcome === 'gate_passed').map((r) => [r.tag, r.commitTarget]),
  )
  const {
    window: published,
    complete,
    resolution,
    saveResolution,
    current,
  } = await discover(db, source, repository, env.served, baseline, finished, new Set(passed.keys()))
  // A later gate must not put a missing earlier publication out of scope.
  const earliest = baseline ?? published.at(-1)?.publishedAt
  if (current && !published.length) facts.current = current
  // A checkpoint can rule out immutable ancestry, but a deferred ref may
  // already have recovered. Recheck those above a prospective winner.
  const diverged = new Set(resolution?.diverged)
  const deferred = new Set(resolution?.deferred)
  const skipped = new Set(resolution?.skipped)
  // Progress allocates work. Only a successful comparison of immutable
  // commits can eliminate a live candidate across passes.
  const compared = new Map(resolution?.comparisons)
  const revisited = new Map(resolution?.revisited)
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
      const contenders = newer.filter((name) => {
        const gated = passed.get(name)!
        if (live && compared.get(name) !== gated) compared.delete(name)
        if (diverged.has(gated) || (live && live.get(name) !== gated)) {
          compared.delete(name)
          return false
        }
        return true
      })
      const batch = priorityBatch(contenders, compared, budget)
      let winner = found
      for (const name of contenders) {
        if (!batch.has(name)) {
          if (!compared.has(name)) exhausted = true
          continue
        }
        const recovered = await candidate(name, passed.get(name)!)
        if (recovered?.holds) {
          // A result behind a gap is provisional. Read it again next pass.
          deferred.delete(name)
          compared.delete(name)
          winner = recovered
          break
        }
        compared.set(name, live?.get(name) ?? null)
      }
      if (!exhausted) releases.unshift(winner)
      break
    }
    if (!complete || (env.mode === 'auto' && releases.some((r) => r.holds))) {
      if (!exhausted) {
        deferred.clear()
        compared.clear()
      }
      return facts
    }
    // An independent allowance keeps a long list of ineligible passed
    // gates from consuming the budget for new publications.
    // Resume only an interrupted scan. After reaching a gate or the end,
    // retry missing earlier tags before accepting any later publication.
    const live = skipped.size ? await snapshot() : undefined
    // A missing or served ref may have changed since the last batch.
    // When the remote cannot exclude it, check GitHub in bulk before
    // falling back to individual lookups in publication order.
    let github: ReadonlyMap<string, string> | undefined
    if (
      source.githubTags &&
      [...skipped].some((tag) => !live || (live.has(tag) && live.get(tag) !== env.served))
    ) {
      try {
        github = await source.githubTags(repository)
      } catch (error) {
        if (error instanceof RateLimited) throw error
        // An incomplete catalogue is never evidence that a tag is missing.
      }
    }
    const refs = github ?? live
    const pending = published
      .slice()
      .reverse()
      .filter(({ tag }) => {
        if (passed.has(tag)) return false
        if (refs && revisited.get(tag) !== refs.get(tag)) revisited.delete(tag)
        if (skipped.has(tag) && refs && (!refs.has(tag) || refs.get(tag) === env.served)) {
          revisited.delete(tag)
          return false
        }
        return true
      })
    const prefix: string[] = []
    for (const { tag } of pending) {
      if (!skipped.has(tag)) break
      prefix.push(tag)
    }
    const retries = priorityBatch(prefix, revisited, 8)
    let pendingBudget = 8
    let gap = false
    for (const { tag, publishedAt } of pending) {
      if (skipped.has(tag)) {
        if (!retries.has(tag)) {
          if (!revisited.has(tag)) gap = true
          continue
        }
      } else {
        if (pendingBudget === 0) break
        pendingBudget--
      }
      const commit = await resolveTag(source, repository, tag)
      if (commit === null || commit === env.served) {
        if (commit && !baseline)
          facts.current = { tag, commit, publishedAt: earliest ?? publishedAt }
        if (skipped.has(tag)) revisited.set(tag, refs?.get(tag) ?? null)
        skipped.add(tag)
        continue
      }
      if (gap) {
        skipped.delete(tag)
        revisited.delete(tag)
        break
      }
      skipped.clear()
      revisited.clear()
      if (env.served) facts.publicationBaseline = earliest
      if (!commit) facts.unresolved = { tag, newerCount: 0 }
      else releases.push({ tag, commit, checked: false, attempted: false, holds: null })
      break
    }
    if (published.every((r) => passed.has(r.tag) || skipped.has(r.tag))) {
      skipped.clear()
      revisited.clear()
    }
    if (!exhausted) {
      deferred.clear()
      compared.clear()
    }
    return facts
  } finally {
    if (resolution && saveResolution) {
      resolution.diverged = [...diverged]
      resolution.deferred = [...deferred]
      resolution.skipped = [...skipped]
      resolution.comparisons = [...compared]
      resolution.revisited = [...revisited]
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
