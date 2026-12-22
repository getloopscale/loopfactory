import type { ReleaseCheckEvidenceView } from '../../shared/panel'
import { redactSecrets } from '../factory/transcript'

import type { SeenEvidence } from './answer'

/**
 * The evidence of a journey or a finding: what an agent did, what the screen showed and the
 * screenshot it kept, in the order it happened. Pure: it stores and reads nothing. What an agent wrote is kept
 * with secrets redacted; a screenshot is kept as it was taken, which is why it is shown only in the panel and
 * never goes into an issue.
 */

/** A screenshot an agent left in its sandbox. */
export type Shot = { name: string; png: Buffer }

/** How many screenshots are kept of one pass, and how large each may be. */
export const SHOTS_MAX = 12
export const SHOT_BYTES_MAX = 2 * 1024 * 1024

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Whether the bytes are a PNG the panel may serve: the signature, and not past the size kept. */
export const isPng = (bytes: Buffer): boolean =>
  bytes.length > PNG_MAGIC.length &&
  bytes.length <= SHOT_BYTES_MAX &&
  bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)

/** One stored piece of evidence, as the `evidence` column of a journey or a finding holds it. */
export type EvidenceItem = {
  /** `step` for the agent that went through it, `second_pass` for the one that repeated it. */
  kind: 'step' | 'second_pass'
  /** The pass that kept it: `journey:<key>`, `explorer` or `reproduce:<finding id>`. */
  by: string
  did?: string
  saw: string
  url?: string
  /** The `release_check_shot` row of its screenshot. */
  shotId?: number
}

/**
 * What an agent answered as stored evidence, each piece with the screenshot it names when that file was kept.
 * A name with no kept file is dropped from the piece, never invented.
 */
export function evidenceOf(
  by: string,
  kind: EvidenceItem['kind'],
  seen: readonly SeenEvidence[],
  kept: ReadonlyMap<string, number>,
): EvidenceItem[] {
  return seen.map((piece) => {
    const shotId = kept.get(piece.shot)
    return {
      kind,
      by,
      ...(piece.did ? { did: redactSecrets(piece.did) } : {}),
      saw: redactSecrets(piece.saw),
      ...(piece.url ? { url: redactSecrets(piece.url) } : {}),
      ...(shotId === undefined ? {} : { shotId }),
    }
  })
}

/** The kept screenshots no piece of evidence names, each as a piece of its own, so none is lost. */
export function unnamedShots(
  by: string,
  kind: EvidenceItem['kind'],
  kept: ReadonlyMap<string, number>,
  named: readonly SeenEvidence[],
): EvidenceItem[] {
  const used = new Set(named.map((piece) => piece.shot))
  return [...kept]
    .filter(([name]) => !used.has(name))
    .map(([name, shotId]) => ({ kind, by, saw: `Screenshot ${name}`, shotId }))
}

const words = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null

/**
 * What the panel shows of a stored `evidence` column. It reads what older rounds stored too (`observed` where
 * `saw` is now), and leaves out an entry that says nothing.
 */
export function evidenceView(
  stored: readonly Record<string, unknown>[],
): ReleaseCheckEvidenceView[] {
  return stored.flatMap((item) => {
    const saw = words(item.saw) ?? words(item.observed)
    if (saw === null) return []
    return [
      {
        kind: item.kind === 'second_pass' ? ('second_pass' as const) : ('step' as const),
        by: words(item.by),
        did: words(item.did),
        saw,
        url: words(item.url),
        shotId: typeof item.shotId === 'number' ? item.shotId : null,
      },
    ]
  })
}
