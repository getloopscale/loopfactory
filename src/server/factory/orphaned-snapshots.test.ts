import { afterEach, describe, expect, it, vi } from 'vitest'

import { orphanedSnapshots } from './orphaned-snapshots'
import type { ListedSnapshot } from './sandbox'
import { memorySnapshotsSeen, type SnapshotsSeen } from './snapshots-seen'

const GRACE = 30 * 60_000
const MIN = 60_000

afterEach(() => vi.restoreAllMocks())

/** A provider that, like E2B, lists ids with no creation time, and frees one when asked. */
function provider(ids: string[]) {
  const listed = new Set(ids)
  return {
    listSnapshots: async (): Promise<ListedSnapshot[]> => [...listed].map((id) => ({ id })),
    deleteSnapshot: async (id: string) => void listed.delete(id),
  }
}

const pass = (
  p: ReturnType<typeof provider>,
  seen: SnapshotsSeen,
  now: number,
  keep: string[] = [],
) =>
  orphanedSnapshots({
    listSnapshots: p.listSnapshots,
    keep: new Set(keep),
    seen,
    now,
    graceMs: GRACE,
  })

describe('snapshots nothing needs, seen by several supervisors', () => {
  it('two supervisors sharing a store keep one orphan finding and delete it after the grace period', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const p = provider(['snap-orphan'])
    const store = memorySnapshotsSeen()
    // The panel and a worker each run the supervisor, taking turns, with the same store.
    const panel = (now: number) => pass(p, store, now)
    const worker = (now: number) => pass(p, store, now)

    expect((await panel(0))!.found).toEqual([])
    expect((await worker(10 * MIN))!.found).toEqual([])
    expect((await panel(20 * MIN))!.found).toEqual([])

    // Past the grace period every pass, whoever runs it, reports the same finding, so it never resolves.
    for (const [i, now] of [31 * MIN, 36 * MIN, 41 * MIN].entries()) {
      const seen = await (i % 2 ? panel : worker)(now)
      expect(seen!.found.map((f) => f.key)).toEqual(['orphaned:snapshot:snap-orphan'])
      expect(seen!.deletable).toEqual(['snap-orphan'])
    }

    await p.deleteSnapshot('snap-orphan')
    const after = await worker(46 * MIN)
    expect(after).toEqual({ found: [], deletable: [] })
  })

  it('with a store each, as before, the second supervisor would not see the orphan the first one reports', async () => {
    const p = provider(['snap-orphan'])
    const panelStore = memorySnapshotsSeen()
    await pass(p, panelStore, 0)
    expect((await pass(p, panelStore, 31 * MIN))!.found).toHaveLength(1)
    expect((await pass(p, memorySnapshotsSeen(), 31 * MIN))!.found).toEqual([])
  })

  it('keeps the snapshots questions and sessions need, and the ones still inside the grace period', async () => {
    const p = provider(['snap-question', 'snap-orphan'])
    const store = memorySnapshotsSeen()
    await pass(p, store, 0, ['snap-question'])
    const later = await orphanedSnapshots({
      listSnapshots: async () => [
        { id: 'snap-question' },
        { id: 'snap-orphan' },
        { id: 'snap-young', createdAt: new Date(31 * MIN - MIN) },
        { id: 'snap-old', createdAt: new Date(0), sizeBytes: 823_000_000 },
      ],
      keep: new Set(['snap-question']),
      seen: store,
      now: 31 * MIN,
      graceMs: GRACE,
    })
    expect(later!.deletable).toEqual(['snap-orphan', 'snap-old'])
    expect(later!.found[1]).toMatchObject({
      ref: 'snap-old',
      taskId: null,
      detail: 'a snapshot of 823 MB that no waiting question needs',
    })
  })
})

describe('a listing that fails', () => {
  it('a failed listing reports nothing and records nothing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const seen = vi.fn<SnapshotsSeen>(async () => new Map())
    const result = await orphanedSnapshots({
      listSnapshots: async () => {
        throw new Error('503 from the provider')
      },
      keep: new Set(),
      seen,
      now: 0,
      graceMs: GRACE,
    })
    expect(result).toBeNull()
    expect(seen).not.toHaveBeenCalled()
    expect(logged.mock.calls[0][0]).toContain('snapshot_list_failed')
  })
})
