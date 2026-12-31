import { describe, expect, it } from 'vitest'

import type { ListedSnapshot } from './sandbox'
import { memorySnapshotsSeen, type SnapshotsSeen } from './snapshots-seen'
import { jobOf, RUN_JOBS, snapshotAges, snapshotDetail } from './supervise'

const failed = { id: '7', failed: true, error: 'boom' }
const live = { id: '7', failed: false, error: null }
const other = { id: '8', failed: false, error: null }

describe('the job that stands for a queued task', () => {
  it('is the live one when a failed row of the same task is kept beside it, in either order', () => {
    expect(jobOf([failed, live], 7)).toBe(live)
    expect(jobOf([live, failed], 7)).toBe(live)
  })

  it('is the failed one when no live row is left, and none when the task has no row', () => {
    expect(jobOf([other, failed], 7)).toBe(failed)
    expect(jobOf([other], 7)).toBeUndefined()
    expect(jobOf([], 7)).toBeUndefined()
  })
})

describe('the jobs whose lock keeps a run alive', () => {
  it('are the ones that run a task, and no other job of it', () => {
    expect([...RUN_JOBS].sort()).toEqual(['merge-task', 'resume-task', 'run-task'])
  })
})

describe('the age of a snapshot', () => {
  /** One pass: the listing is recorded in the shared store, then the ages are read from what it answers. */
  async function agesFrom(store: SnapshotsSeen, snaps: ListedSnapshot[], now: number) {
    const seen = await store(
      snaps.filter((s) => !s.createdAt).map((s) => s.id),
      now,
    )
    return { ages: snapshotAges(snaps, now, seen), seen }
  }

  it('runs from its creation time when the provider gives one', async () => {
    const { ages, seen } = await agesFrom(
      memorySnapshotsSeen(),
      [{ id: 'a', createdAt: new Date(1_000) }],
      5_000,
    )
    expect(ages).toEqual([4_000])
    expect(seen.size).toBe(0)
  })

  it('runs from the first time it was seen when the provider gives none, and forgets one no longer listed', async () => {
    const store = memorySnapshotsSeen()
    expect((await agesFrom(store, [{ id: 'a' }, { id: 'b' }], 1_000)).ages).toEqual([0, 0])
    const second = await agesFrom(store, [{ id: 'a' }], 7_000)
    expect(second.ages).toEqual([6_000])
    expect([...second.seen.keys()]).toEqual(['a'])
    expect((await agesFrom(store, [{ id: 'a' }, { id: 'b' }], 9_000)).ages).toEqual([8_000, 0])
  })

  it('runs from the first time any process saw it when the provider gives none', () => {
    const seen = new Map([['a', 1_000]])
    expect(snapshotAges([{ id: 'a' }, { id: 'b' }], 7_000, seen)).toEqual([6_000, 0])
  })
})

describe('what a snapshot finding says', () => {
  it('gives the size only when the provider said it', () => {
    expect(snapshotDetail(823_000_000)).toBe('a snapshot of 823 MB that no waiting question needs')
    expect(snapshotDetail(undefined)).toBe('a snapshot that no waiting question needs')
  })
})
