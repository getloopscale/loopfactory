/**
 * Whether production moves to a release of the factory's own repository (#1188, #1306). Pure: `facts.ts` reads what
 * these functions decide over, and `apply.ts` does what they say. Every pass decides from what it read in that pass;
 * nothing a pass decided is kept for the next one, only what happened (a gate's result, a deploy).
 */
import type { CoordinatorMode } from '../coordinator/mode'
import type { TaskStage } from '../db/schema'

/** `off`, `trial` (decide and record, deploy nothing) or `auto`: the coordinator's three modes. */
export type SelfDeployMode = CoordinatorMode

/** A pass considers only this many of the newest published releases; an older one is superseded by a newer. */
export const SELF_DEPLOY_WINDOW = 10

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
 * What an attempt became. `gating` is a gate that runs, `gate_step` one of its steps, `gate_passed` and
 * `gate_failed` its result for the commit it tested. `blocked` is a decision that deployed nothing, or a pass that
 * could not read what it decides over; `trial` is a deploy the mode kept from starting, `deploying` an attempt whose
 * transient unit has not reported yet, `drained` what its drain of the workers did. `rolled_back` is a deploy that
 * failed and put back the commit served before; `failed` one that could not even do that, or never started.
 * `waiting` is kept for the rows older attempts left.
 */
export const ATTEMPT_OUTCOMES = [
  'gating',
  'gate_step',
  'gate_passed',
  'gate_failed',
  'drained',
  'blocked',
  'waiting',
  'trial',
  'deploying',
  'deployed',
  'rolled_back',
  'failed',
] as const
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number]

/** The outcomes of a deploy that ran: a tag at that commit is never attempted again on its own. */
export const ENDED_OUTCOMES: readonly AttemptOutcome[] = ['deployed', 'rolled_back', 'failed']

export type Release = { tag: string; commit: string }

/** A release of the window with what was recorded for its tag, read in the same pass. */
export type Candidate = Release & {
  /** The gate's result on the commit the tag points at now; null when none ran on it. */
  gate: 'passed' | 'failed' | null
  /** A gate passed on another commit of the tag: the tag moved since. */
  moved: boolean
  /** A deploy of the tag at this commit already ran (`ENDED_OUTCOMES`). */
  attempted: boolean
  /** Whether the commit holds the served commit in its history; undefined when the pass did not need to ask. */
  holds?: boolean
}

export type DeployFacts = {
  mode: SelfDeployMode
  served: string | null
  deploying: boolean
  gating: boolean
  /** Whether the repository published any release. */
  listed: boolean
  /**
   * The newest `SELF_DEPLOY_WINDOW` releases, newest first, but those whose commit production serves: whatever
   * their place, whether the others hold the served commit is read, never inferred from the order.
   */
  releases: Candidate[]
  /** A read the pass needed failed, so it does nothing; the next pass reads again. */
  unread?: string
  lastId: number
}

export type DeployDecision =
  | { action: 'none'; reason: 'off' | 'deploying' | 'gating' | 'no_release' | 'served' | 'pending' }
  | (Release & { action: 'blocked' | 'trial' | 'deploy'; reason: string })

/** The releases production may take, newest first: a passed gate on their current commit, never deployed. */
export const deployable = (releases: readonly Candidate[]) =>
  releases.filter((r) => r.gate === 'passed' && !r.attempted)

/** The releases that wait for a gate, oldest first: none ran on their current commit, never deployed. */
export const gateable = (releases: readonly Candidate[]) =>
  releases.filter((r) => r.gate === null && !r.attempted).reverse()

const idle = (facts: DeployFacts) =>
  facts.mode !== 'off' && !facts.deploying && !facts.gating && !facts.unread

/** The oldest release of the window that waits for a gate and holds what production serves. */
export function nextGate(facts: DeployFacts) {
  if (!idle(facts)) return
  return gateable(facts.releases).find((r) => r.holds === true)
}

export function decideDeploy(facts: DeployFacts): DeployDecision {
  if (facts.mode === 'off') return { action: 'none', reason: 'off' }
  if (facts.deploying) return { action: 'none', reason: 'deploying' }
  if (facts.gating) return { action: 'none', reason: 'gating' }
  if (facts.unread) return { action: 'blocked', tag: '', commit: '', reason: facts.unread }
  const candidates = deployable(facts.releases)
  const chosen = candidates.find((r) => r.holds === true)
  if (chosen) {
    const { tag, commit } = chosen
    return facts.mode === 'trial'
      ? { action: 'trial', tag, commit, reason: `trial: ${tag} would be deployed` }
      : { action: 'deploy', tag, commit, reason: `the staging gate of ${tag} passed` }
  }
  const diverged = facts.releases.find((r) => r.holds === false)
  const moved = facts.releases.find((r) => r.moved && r.gate === null && !r.attempted)
  const refused = [diverged, moved]
    .filter((r) => r !== undefined)
    .sort((a, b) => facts.releases.indexOf(a) - facts.releases.indexOf(b))[0]
  if (refused)
    return {
      action: 'blocked',
      tag: refused.tag,
      commit: refused.commit,
      reason:
        refused === moved
          ? 'the tag moved after its gate passed'
          : 'the release is older or its history diverged from production',
    }
  if (!facts.listed) return { action: 'none', reason: 'no_release' }
  return { action: 'none', reason: facts.releases.length ? 'pending' : 'served' }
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
