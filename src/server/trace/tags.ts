import type { OutcomeLabel } from './outcome'

/**
 * What the factory learns of a pass after it was sent, as trace tags in LoopTrace (#1891). Spans never change there,
 * so a span carries what happened during the pass; a tag carries what is learned later, and the owner filters by it
 * (`GET /v1/traces?tag=`). Pure, so the names are tested without a database.
 */

/** Every outcome a pass settled with: `outcome:released`, `outcome:sent_back`, ... */
export const outcomeTag = (label: OutcomeLabel) => `outcome:${label}`

/** A pass whose task's merge, or the configuration it ran under, was reverted. */
export const REVERTED_TAG = 'reverted'

/** The configuration a pass ran under: the merge commit of the configuration watch's integration, short. */
export const configTag = (sha: string) => `config:${sha.slice(0, 7)}`

/**
 * The tags of a settled outcome: the outcome, `reverted` for a reverted merge (`watch-main`), and the configuration
 * the pass ran under when the factory watched one before it.
 */
export function outcomeTags(label: OutcomeLabel, configSha?: string | null): string[] {
  return [
    outcomeTag(label),
    ...(label === 'reverted' ? [REVERTED_TAG] : []),
    ...(configSha ? [configTag(configSha)] : []),
  ]
}

/** The key of a pass's `reverted` tag for a reverted configuration: sent once per pass and destination. */
export const revertedTagKey = (runId: number) => `tag-${REVERTED_TAG}-${runId}`
