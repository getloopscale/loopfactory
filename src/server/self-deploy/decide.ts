import type { RoundState } from '../dogfood/decide'

/**
 * Whether production moves to a release of the factory's own repository (#1188). Pure: `facts.ts` reads, `apply.ts`
 * records and launches. Production follows only the newest release, once its dogfood round on staging ended
 * `passed`, only when git says it contains what production serves, and never while a task is in a stage a restart
 * would cut.
 */

export type SelfDeployMode = 'off' | 'trial' | 'auto'

/** The stages a restart of the server and the workers would cut; `scripts/deploy.sh` waited for the same ones. */
export const BUSY_STAGES = ['sandbox', 'build', 'push', 'verify', 'review', 'pr'] as const

/**
 * What an attempt or a decision ended as. `held` and `trial` deploy nothing. `deferred` is an attempt whose unit
 * found a task in a stage a restart would cut once the workers stopped, and changed nothing: unlike the others it
 * does not count as the tag's attempt, so the tag is tried again.
 */
export const SELF_DEPLOY_OUTCOMES = [
  'held',
  'trial',
  'started',
  'deployed',
  'rolled_back',
  'failed',
  'deferred',
] as const
export type SelfDeployOutcome = (typeof SELF_DEPLOY_OUTCOMES)[number]

/** The outcomes of an attempt: a tag that has one is never deployed again on its own. */
export const ATTEMPTS: readonly SelfDeployOutcome[] = [
  'started',
  'deployed',
  'rolled_back',
  'failed',
]

/** Why nothing deploys, as a word the history groups by: a new row is recorded only when the word changes. */
export const HOLD_CODES = [
  'no_release',
  'not_passed',
  'unknown_served',
  'served',
  'older',
  'unknown_order',
  'attempted',
  'in_flight',
  'busy',
] as const
export type HoldCode = (typeof HOLD_CODES)[number]

export type ReleaseFact = {
  tag: string
  sha: string
  /** The state of the release's dogfood round, or null when it has none. */
  round: RoundState | null
  /** The commit a round of the same tag tested, when it is not `sha`: that round is not this release's. */
  roundSha?: string
}

export type SelfDeployFacts = {
  /** The releases of the factory's own repository, newest first. */
  releases: ReleaseFact[]
  /** The commit production serves, null when its build does not say. */
  served: string | null
  /**
   * Whether the served commit is an ancestor of each release commit, by commit, as git answered it in the production
   * checkout; missing or null when git could not tell.
   */
  servedIsAncestorOf: Record<string, boolean | null>
  /** The tags that already had an attempt, with how the last one ended. */
  attempted: Record<string, SelfDeployOutcome>
  /** An attempt started and not ended yet. */
  inFlight: { tag: string } | null
  /** The tasks in a stage of `BUSY_STAGES`. */
  busy: { taskId: number; stage: string }[]
}

export type SelfDeployDecision =
  | { kind: 'deploy'; tag: string; sha: string; before: string; reason: string }
  | { kind: 'hold'; code: HoldCode; tag: string | null; sha: string | null; reason: string }

const short = (sha: string) => sha.slice(0, 12)

const ROUND_WORDS: Record<RoundState, string> = {
  running: 'its dogfood round is still running',
  passed: 'its dogfood round passed',
  found: 'its dogfood round found problems',
  incomplete: 'its dogfood round ended incomplete',
}

const roundWords = (release: ReleaseFact) =>
  release.round
    ? ROUND_WORDS[release.round]
    : release.roundSha
      ? `its dogfood round tested ${short(release.roundSha)}, not ${short(release.sha)}, the commit it delivered`
      : 'it has no dogfood round'

export function decideSelfDeploy(facts: SelfDeployFacts): SelfDeployDecision {
  const hold = (code: HoldCode, release: ReleaseFact | null, reason: string) =>
    ({
      kind: 'hold',
      code,
      tag: release?.tag ?? null,
      sha: release?.sha ?? null,
      reason,
    }) as const
  const [target] = facts.releases
  if (!target) return hold('no_release', null, 'the factory has delivered no release')
  // Only the newest release counts: an older one that passed is superseded, never deployed in its place.
  if (target.round !== 'passed') {
    const superseded = facts.releases.slice(1).find((r) => r.round === 'passed')
    const also = superseded ? `; ${superseded.tag} passed, but a newer release supersedes it` : ''
    return hold('not_passed', target, `${target.tag} is not deployed: ${roundWords(target)}${also}`)
  }
  if (!facts.served)
    return hold(
      'unknown_served',
      target,
      `production does not say which commit it serves, so ${target.tag} is not deployed`,
    )
  if (facts.served === target.sha) return hold('served', target, `production serves ${target.tag}`)
  // Every other target needs git to say it contains what production serves: a delivery time proves nothing.
  const ancestor = facts.servedIsAncestorOf[target.sha]
  if (ancestor === false)
    return hold(
      'older',
      target,
      `${target.tag} (${short(target.sha)}) does not contain ${short(facts.served)}, which production serves: it is older or diverged`,
    )
  if (ancestor !== true)
    return hold(
      'unknown_order',
      target,
      `git could not tell whether ${target.tag} is newer than ${short(facts.served)}, which production serves`,
    )
  const last = facts.attempted[target.tag]
  if (last)
    return hold(
      'attempted',
      target,
      `${target.tag} was already attempted (${last}); only a newer passed release is deployed`,
    )
  if (facts.inFlight)
    return hold('in_flight', target, `the deploy of ${facts.inFlight.tag} has not ended`)
  if (facts.busy.length) {
    const stages = [...new Set(facts.busy.map((b) => b.stage))].join(', ')
    return hold(
      'busy',
      target,
      `${target.tag} waits: ${facts.busy.length} task(s) in ${stages}, which a restart would cut`,
    )
  }
  return {
    kind: 'deploy',
    tag: target.tag,
    sha: target.sha,
    before: facts.served,
    reason: `${target.tag} passed its dogfood round`,
  }
}
