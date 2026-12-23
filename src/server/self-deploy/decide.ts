/**
 * Whether production moves to a release of the factory's own repository (#1188). Pure: `facts.ts` reads what
 * these functions decide over, and `apply.ts` does what they say.
 */
import type { CoordinatorMode } from '../coordinator/mode'
import type { TaskStage } from '../db/schema'

/** `off`, `trial` (decide and record, deploy nothing) or `auto`: the coordinator's three modes. */
export type SelfDeployMode = CoordinatorMode

/** Stages whose first entry waits while production is being replaced. */
export const BUSY_STAGES = [
  'sandbox',
  'plan',
  'build',
  'push',
  'verify',
  'review',
  'merge',
  'pr',
] as const satisfies readonly TaskStage[]

/**
 * What an attempt became. `blocked` and `waiting` are decisions that deployed nothing, `trial` is a deploy the mode
 * kept from starting, `deploying` an attempt whose transient unit has not reported yet. `rolled_back` is a deploy
 * that failed and put back the commit served before; `failed` one that could not even do that, or never started.
 */
export const ATTEMPT_OUTCOMES = [
  'gating',
  'gate_step',
  'gate_passed',
  'gate_failed',
  'drained',
  'current',
  'blocked',
  'waiting',
  'trial',
  'deploying',
  'deployed',
  'rolled_back',
  'failed',
] as const
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number]

/** The outcomes of a deploy that ran: a tag with one of them is never attempted again on its own. */
export const ENDED_OUTCOMES: readonly AttemptOutcome[] = ['deployed', 'rolled_back', 'failed']

export type Release = { tag: string; commit: string }
export type Candidate = Release & {
  passed?: string
  checked: boolean
  attempted: boolean
  holds: boolean | null
}
export type DeployFacts = {
  mode: SelfDeployMode
  served: string | null
  deploying: boolean
  gating: boolean
  // Publication order, newest first.
  releases: Candidate[]
  /** Newer pending releases wait for this older publication to resolve. */
  unresolved?: { tag: string; newerCount: number }
  current?: Release & { publishedAt: Date }
  publicationBaseline?: Date
  lastId: number
}

export type DeployDecision =
  | {
      action: 'none'
      reason: 'off' | 'deploying' | 'gating' | 'no_release' | 'served' | 'unresolved'
    }
  | (Release & { action: 'blocked' | 'trial' | 'deploy'; reason: string })

export function nextGate(facts: DeployFacts) {
  if (facts.mode === 'off' || facts.deploying || facts.gating || !facts.served) return
  return facts.releases
    .slice(facts.unresolved?.newerCount ?? 0)
    .reverse()
    .find((r) => !r.checked && !r.attempted && r.commit !== facts.served)
}

export function decideDeploy(facts: DeployFacts): DeployDecision {
  if (facts.mode === 'off') return { action: 'none', reason: 'off' }
  if (facts.deploying) return { action: 'none', reason: 'deploying' }
  if (facts.gating) return { action: 'none', reason: 'gating' }
  let refused: DeployDecision | undefined
  for (const { tag, commit, passed, holds, attempted } of facts.releases) {
    if (commit === facts.served) continue
    if (attempted) continue
    if (facts.served && !passed) continue
    let reason: string | undefined
    if (!facts.served) reason = 'production does not say which commit it serves'
    else if (passed !== commit) reason = 'the tag moved after its gate passed'
    else if (holds === null) reason = 'the ancestry of the served commit could not be read'
    else if (!holds) reason = 'the release is older or its history diverged from production'
    if (reason) {
      refused ??= { action: 'blocked', tag, commit, reason }
      continue
    }
    return facts.mode === 'trial'
      ? { action: 'trial', tag, commit, reason: `trial: ${tag} would be deployed` }
      : { action: 'deploy', tag, commit, reason: `the staging gate of ${tag} passed` }
  }
  if (refused) return refused
  if (facts.unresolved) return { action: 'none', reason: 'unresolved' }
  return { action: 'none', reason: facts.releases.length ? 'served' : 'no_release' }
}

/** A systemd unit name for the tag's deploy: what a unit name cannot hold becomes `_`. */
export const unitName = (tag: string) =>
  `aifactory-self-deploy-${tag.replace(/[^A-Za-z0-9:_.-]/g, '_')}`

/** Launches have their own row. Repeat a refusal or trial only when its evidence changes. */
export function recordable(
  decision: DeployDecision,
  last: { tag: string; outcome: string; reason: string; commitTarget: string } | undefined,
) {
  if (decision.action === 'none' || decision.action === 'deploy') return false
  return (
    last?.tag !== decision.tag ||
    last.outcome !== decision.action ||
    last.reason !== decision.reason ||
    last.commitTarget !== decision.commit
  )
}
