import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import type { Database } from '../db'
import { setting } from '../db/schema'
import { RateLimited } from '../github/rate-limit'
import type { DeploySource } from './facts'

export type Publication = { tag: string; publishedAt: Date }
const newestFirst = (a: Publication, b: Publication) =>
  +b.publishedAt - +a.publishedAt || b.tag.localeCompare(a.tag, 'en', { numeric: true })

// Each interrupted recheck remembers which ref the listing showed (null
// when unavailable). A later listing can invalidate that negative result.
const rechecks = z.array(z.tuple([z.string(), z.string().nullable()])).default([])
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
      rechecked: rechecks,
      revalidated: rechecks,
    })
    .optional(),
  current: z
    .object({ tag: z.string(), commit: z.string(), publishedAt: z.coerce.date() })
    .optional(),
  excluded: z.array(z.string()).default([]),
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
) {
  const key = 'self-deploy:discovery:' + repository
  const [saved] = await db.select().from(setting).where(eq(setting.key, key))
  const state = checkpoint.parse(
    saved ? JSON.parse(saved.value) : { page: 1, pending: [], inspected: [] },
  )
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
  const excluded = new Set(state.excluded)
  const through = state.through ?? baseline?.getTime()
  const head = releases.filter((r) => !r.tag.startsWith('pre/')).sort(newestFirst)
  const newest = Math.max(state.newest ?? 0, through ?? 0, head[0]?.publishedAt.getTime() ?? 0)
  let current = state.current?.commit === served ? state.current : undefined
  // A deleted release must not remain eligible just because its tag still exists.
  if (state.page === 1) {
    const names = new Set(head.map((r) => r.tag))
    const oldest = head.at(-1)?.publishedAt
    for (const r of state.pending)
      if (!names.has(r.tag) && (!more || (oldest && r.publishedAt > oldest))) pending.delete(r.tag)
  }
  for (const { tag, publishedAt } of head) {
    if (finished.has(tag) || inspected.has(tag) || excluded.has(tag)) continue
    if (baseline && publishedAt < baseline) continue
    if (!baseline && through !== undefined && +publishedAt < through && !pending.has(tag)) continue
    pending.set(tag, { tag, publishedAt })
  }
  for (const tag of finished) pending.delete(tag)
  const sorted = [...pending.values()].sort(newestFirst)
  let complete = !more || (through !== undefined && releases.some((r) => +r.publishedAt < through))
  let page = state.page + 1
  let limited: RateLimited | undefined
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
          pending.delete(release.tag)
        } else if (
          !(await source.contains(repository, commit, served)) &&
          (await source.contains(repository, served, commit))
        )
          pending.delete(release.tag)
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
      if (!pending.has(release.tag)) excluded.add(release.tag)
      inspected.add(release.tag)
    }
  }
  const window = sorted.filter((r) => pending.has(r.tag))
  const resolution =
    state.resolution?.served === served
      ? state.resolution
      : {
          served,
          diverged: [],
          deferred: [],
          skipped: [],
          rechecked: [],
          revalidated: [],
        }
  const next = {
    page: complete ? 1 : page,
    pending: window,
    inspected: complete ? [] : [...inspected],
    through: complete ? newest : state.through,
    newest,
    resolution,
    current: complete ? undefined : current,
    excluded: [...excluded],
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
