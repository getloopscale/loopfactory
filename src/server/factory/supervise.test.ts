import { describe, expect, it } from 'vitest'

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
    expect([...RUN_JOBS].sort()).toEqual([
      'evaluate-change',
      'merge-task',
      'resume-task',
      'run-task',
    ])
  })
})

describe('the age of a snapshot', () => {
  it('runs from its creation time when the provider gives one', () => {
    const seen = new Map<string, number>()
    expect(snapshotAges([{ id: 'a', createdAt: new Date(1_000) }], 5_000, seen)).toEqual([4_000])
    expect(seen.size).toBe(0)
  })

  it('runs from the first time it was seen when the provider gives none, and forgets one no longer listed', () => {
    const seen = new Map<string, number>()
    expect(snapshotAges([{ id: 'a' }, { id: 'b' }], 1_000, seen)).toEqual([0, 0])
    expect(snapshotAges([{ id: 'a' }], 7_000, seen)).toEqual([6_000])
    expect([...seen.keys()]).toEqual(['a'])
    expect(snapshotAges([{ id: 'a' }, { id: 'b' }], 9_000, seen)).toEqual([8_000, 0])
  })
})

describe('what a snapshot finding says', () => {
  it('gives the size only when the provider said it', () => {
    expect(snapshotDetail(823_000_000)).toBe('a snapshot of 823 MB that no waiting question needs')
    expect(snapshotDetail(undefined)).toBe('a snapshot that no waiting question needs')
  })
})
