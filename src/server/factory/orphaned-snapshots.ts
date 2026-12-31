import type { Found } from './findings'
import type { ListedSnapshot } from './sandbox'
import type { SnapshotsSeen } from './snapshots-seen'

/**
 * How old each snapshot is, as far as the supervisor can tell: from its creation time, or, when the provider gives
 * none, from the first time any process saw it (`seen`, which the shared store answers).
 */
export function snapshotAges(
  snaps: readonly ListedSnapshot[],
  now: number,
  seen: ReadonlyMap<string, number>,
): number[] {
  return snaps.map((snap) => {
    if (snap.createdAt) return now - snap.createdAt.getTime()
    return now - (seen.get(snap.id) ?? now)
  })
}

/** What a snapshot finding says, with its size only when the provider gave one. */
export function snapshotDetail(sizeBytes: number | undefined): string {
  const size = sizeBytes === undefined ? '' : ` of ${Math.round(sizeBytes / 1e6)} MB`
  return `a snapshot${size} that no waiting question needs`
}

export type OrphanedSnapshots = {
  found: Found[]
  /** The snapshots nothing needs and older than the grace period: the supervisor deletes them. */
  deletable: string[]
}

/**
 * The snapshots nothing in `keep` needs and older than the grace period. A listing that fails says nothing: it
 * gives `null`, records no first-seen time, and so resolves no finding.
 */
export async function orphanedSnapshots(input: {
  listSnapshots: () => Promise<ListedSnapshot[]>
  keep: ReadonlySet<string | null>
  seen: SnapshotsSeen
  now: number
  graceMs: number
}): Promise<OrphanedSnapshots | null> {
  let snaps: ListedSnapshot[]
  try {
    snaps = await input.listSnapshots()
  } catch (error) {
    console.error(JSON.stringify({ event: 'snapshot_list_failed', error: String(error) }))
    return null
  }
  const undated = snaps.filter((s) => !s.createdAt).map((s) => s.id)
  const seen = await input.seen(undated, input.now)
  const ages = snapshotAges(snaps, input.now, seen)
  const result: OrphanedSnapshots = { found: [], deletable: [] }
  for (const [i, snap] of snaps.entries()) {
    if (input.keep.has(snap.id) || ages[i] <= input.graceMs) continue
    result.found.push({
      key: `orphaned:snapshot:${snap.id}`,
      kind: 'orphaned',
      subject: 'snapshot',
      taskId: null,
      ref: snap.id,
      detail: snapshotDetail(snap.sizeBytes),
    })
    result.deletable.push(snap.id)
  }
  return result
}
