import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import type { Database } from '../db'
import { setting } from '../db/schema'
import { RateLimited } from '../github/rate-limit'
import type { DeploySource } from './facts'

export type Publication = { tag: string; publishedAt: Date }
const newestFirst = (a: Publication, b: Publication) =>
  +b.publishedAt - +a.publishedAt || b.tag.localeCompare(a.tag, 'en', { numeric: true })

// Keep the front fresh on each pass. Work back from the lowest priority
// so the last batch before admission checks the nearest contenders first.
export function priorityBatch(
  tags: string[],
  checked: { has(tag: string): boolean },
  limit: number,
) {
  const front = tags.slice(0, 1)
  const rest = tags.slice(front.length).filter((tag) => !checked.has(tag))
  return new Set([...front, ...rest.slice(front.length - limit)])
}

const checkedRefs = z.array(z.tuple([z.string(), z.string().nullable()])).default([])
const checkpoint = z.object({
  page: z.number().int().positive(),
  through: z.number().optional(),
  newest: z.number().optional(),
  resolution: z
    .object({
      served: z.string(),
      diverged: z.array(z.string()),
      deferred: z.array(z.string()),
      skipped: z.array(z.string()),
      comparisons: checkedRefs,
      revisited: checkedRefs,
    })
    .optional(),
  current: z
    .object({ tag: z.string(), commit: z.string(), publishedAt: z.coerce.date() })
    .optional(),
  history: z
    .array(z.object({ tag: z.string(), publishedAt: z.coerce.date(), commit: z.string() }))
    .default([]),
  reviewed: z.array(z.string()).default([]),
  excluded: z.array(z.string()).optional(),
  pending: z.array(z.object({ tag: z.string(), publishedAt: z.coerce.date() })),
  inspected: z.array(z.string()),
})

/** Read one page per pass. Retain outstanding publications even when a gate
 * outlasts the page they appeared on. During activation, exclude historical
 * ancestors in batches. A checkpoint never authorizes a deployment. */
export async function discover(
  db: Database,
  source: DeploySource,
  repository: string,
  served: string | null,
  baseline: Date | null | undefined,
  finished: Set<string>,
  passed: Set<string>,
) {
  const key = 'self-deploy:discovery:' + repository
  const [saved] = await db.select().from(setting).where(eq(setting.key, key))
  const state = checkpoint.parse(
    saved ? JSON.parse(saved.value) : { page: 1, pending: [], inspected: [] },
  )
  // Old checkpoints kept only the names of exclusions, with no evidence
  // that can be refreshed. Rebuild an unfinished activation from page one.
  if (
    !baseline &&
    (state.excluded?.length || (state.resolution && state.resolution.served !== served))
  ) {
    state.page = 1
    state.through = undefined
    state.inspected = []
    state.history = []
    state.reviewed = []
    state.current = undefined
  }
  const batch = await source.releases(repository, state.page)
  const { releases, more } = Array.isArray(batch) ? { releases: batch, more: false } : batch
  if (!served)
    return {
      window: releases
        .filter((r) => !r.tag.startsWith('pre/'))
        .sort(newestFirst)
        .slice(0, 1),
      complete: true,
    }
  const pending = new Map(
    state.pending.filter((r) => !baseline || r.publishedAt >= baseline).map((r) => [r.tag, r]),
  )
  const inspected = new Set(state.inspected)
  const history = new Map(
    state.history
      .filter((r) => !finished.has(r.tag) && (!baseline || r.publishedAt >= baseline))
      .map((r) => [r.tag, r]),
  )
  const reviewed = new Set(state.reviewed)
  const through = state.through ?? baseline?.getTime()
  const head = releases.filter((r) => !r.tag.startsWith('pre/')).sort(newestFirst)
  const newest = Math.max(state.newest ?? 0, through ?? 0, head[0]?.publishedAt.getTime() ?? 0)
  let current = state.current?.commit === served ? state.current : undefined
  // A deleted release must not remain eligible just because its tag still exists.
  if (state.page === 1) {
    const names = new Set(head.map((r) => r.tag))
    const oldest = head.at(-1)?.publishedAt
    for (const r of [...state.pending, ...history.values()]) {
      if (!names.has(r.tag) && (!more || (oldest && r.publishedAt > oldest))) {
        pending.delete(r.tag)
        history.delete(r.tag)
        if (current?.tag === r.tag) current = undefined
      }
    }
  }
  for (const { tag, publishedAt } of head) {
    if (finished.has(tag) || inspected.has(tag) || history.has(tag)) continue
    if (baseline && publishedAt < baseline) continue
    if (!baseline && through !== undefined && +publishedAt < through && !pending.has(tag)) continue
    pending.set(tag, { tag, publishedAt })
  }
  for (const tag of finished) pending.delete(tag)
  const sorted = [...pending.values()].sort(newestFirst)
  let complete = !more || (through !== undefined && releases.some((r) => +r.publishedAt < through))
  let page = state.page + 1
  let limited: RateLimited | undefined
  let firstResolved: Publication | undefined
  if (!baseline && state.through === undefined) {
    let budget = 12
    for (const release of sorted) {
      if (inspected.has(release.tag)) continue
      if (budget === 0) {
        complete = false
        page = state.page
        break
      }
      budget--
      try {
        const commit = await source.commitOf(repository, release.tag)
        // Publication order says nothing about ancestry. Even behind an
        // alias and a strict ancestor there can still be a waiting release.
        if (commit === served) {
          current ??= { ...release, commit }
          history.set(release.tag, { ...release, commit })
          pending.delete(release.tag)
        } else if (
          !(await source.contains(repository, commit, served)) &&
          (await source.contains(repository, served, commit))
        ) {
          history.set(release.tag, { ...release, commit })
          pending.delete(release.tag)
        } else firstResolved = release
      } catch (error) {
        if (error instanceof RateLimited) {
          if (inspected.size === state.inspected.length) throw error
          limited = error
          page = state.page
          complete = false
          break
        }
        // Resolve missing and unreadable refs again in publication order.
      }
      inspected.add(release.tag)
    }
  }
  // Only a commit can be historical. A tag may have moved while the
  // activation scan visited later pages. Check older exclusions before
  // recording the first waiting publication as the lower boundary.
  if (complete && state.history.length) {
    const prior = state.history
      .filter((r) => history.has(r.tag))
      .sort(newestFirst)
      .reverse()
    let live: ReadonlyMap<string, string> | undefined
    try {
      live = await source.tagSnapshot?.()
    } catch (error) {
      if (error instanceof RateLimited) throw error
    }
    if (!live && source.githubTags) {
      try {
        live = await source.githubTags(repository)
      } catch (error) {
        if (error instanceof RateLimited) throw error
      }
    }
    const waiting = [...pending.keys()].some((tag) => !passed.has(tag))
    const retry = prior.filter((r) => {
      if (live) {
        if (live.has(r.tag) && live.get(r.tag) !== r.commit) reviewed.delete(r.tag)
        return live.get(r.tag) !== r.commit
      }
      // A missing publication can be skipped by the gate. Only a ref
      // resolved this pass can bound the prefix that still needs checking.
      if (firstResolved) return newestFirst(r, firstResolved) > 0
      if (!waiting) return r.tag === current?.tag || !!source.tagSnapshot || !!source.githubTags
      if (!baseline && state.through !== undefined && !state.pending.length)
        return +r.publishedAt >= state.through
      return true
    })
    const check = priorityBatch(
      retry.map((r) => r.tag),
      reviewed,
      8,
    )
    for (const r of retry) {
      if (!check.has(r.tag)) {
        if (!reviewed.has(r.tag)) complete = false
        continue
      }
      try {
        const commit = live?.get(r.tag) ?? (await source.commitOf(repository, r.tag))
        if (
          commit === r.commit ||
          commit === served ||
          (!(await source.contains(repository, commit, served)) &&
            (await source.contains(repository, served, commit)))
        ) {
          history.set(r.tag, { ...r, commit })
          reviewed.add(r.tag)
          if (current?.tag === r.tag && commit !== served) current = undefined
          continue
        }
      } catch (error) {
        if (error instanceof RateLimited) {
          limited = error
          complete = false
          break
        }
        // Uncertain refs must go through ordered resolution, including
        // the normal distinction between missing and unavailable tags.
      }
      if (current?.tag === r.tag) current = undefined
      history.delete(r.tag)
      pending.set(r.tag, { tag: r.tag, publishedAt: r.publishedAt })
    }
    if (!complete) page = state.page
  }
  const window = [...pending.values()].sort(newestFirst)
  const resolution =
    state.resolution?.served === served
      ? state.resolution
      : {
          served,
          diverged: [],
          deferred: [],
          skipped: [],
          comparisons: [],
          revisited: [],
        }
  const next = {
    page: complete ? 1 : page,
    pending: window,
    inspected: complete ? [] : [...inspected],
    through: complete ? newest : state.through,
    newest,
    resolution,
    current: complete ? undefined : current,
    history: [...history.values()],
    reviewed: complete ? [] : [...reviewed],
  }
  const value = JSON.stringify(next)
  // A concurrent pass may have advanced the cursor while GitHub was answering.
  if (value !== saved?.value) {
    const changed = saved
      ? await db
          .update(setting)
          .set({ value, updatedAt: new Date() })
          .where(and(eq(setting.key, key), eq(setting.value, saved.value)))
          .returning({ key: setting.key })
      : await db
          .insert(setting)
          .values({ key, value })
          .onConflictDoNothing()
          .returning({ key: setting.key })
    if (!changed.length) return { window: [], complete: false }
  }
  if (limited) throw limited
  async function saveResolution() {
    const updated = JSON.stringify(next)
    if (updated !== value)
      await db
        .update(setting)
        .set({ value: updated, updatedAt: new Date() })
        .where(and(eq(setting.key, key), eq(setting.value, value)))
  }
  return { window, complete, resolution, saveResolution, current: complete ? current : undefined }
}
