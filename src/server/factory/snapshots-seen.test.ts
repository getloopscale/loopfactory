import { describe, expect, it } from 'vitest'

import { memorySnapshotsSeen, mergeSeen, parseSeen } from './snapshots-seen'

describe('when a snapshot was first seen', () => {
  it('keeps the earliest time any process recorded, and forgets a snapshot no longer listed', () => {
    const prev = { a: 1_000, gone: 2_000 }
    expect(mergeSeen(prev, ['a', 'b'], 5_000)).toEqual({ a: 1_000, b: 5_000 })
  })

  it('takes the earlier clock when another process recorded a later time', () => {
    expect(mergeSeen({ a: 9_000 }, ['a'], 5_000)).toEqual({ a: 5_000 })
  })

  it('reads an unreadable stored value as nothing seen yet', () => {
    expect(parseSeen(undefined)).toEqual({})
    expect(parseSeen('not json')).toEqual({})
    expect(parseSeen('[1]')).toEqual({})
    expect(parseSeen('{"a":1000,"b":"x"}')).toEqual({ a: 1_000 })
  })

  it('is shared by everyone holding the same store', async () => {
    const store = memorySnapshotsSeen()
    await store(['a'], 1_000)
    expect((await store(['a'], 4_000)).get('a')).toBe(1_000)
    expect((await store([], 5_000)).size).toBe(0)
  })
})
