/**
 * Whether production moves to a release of the factory's own repository (#1188). Pure: `facts.ts` reads what
 * these functions decide over, and `apply.ts` does what they say.
 */
import type { CoordinatorMode } from '../coordinator/mode'
import type { TaskStage } from '../db/schema'
import type { Version } from './tags'

/** `off`, `trial` (decide and record, deploy nothing) or `auto`: the coordinator's three modes. */
export type SelfDeployMode = CoordinatorMode

/** Existing work may finish while new runs are held during deployment. */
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
  'gate_passed',
  'gate_failed',
  'read_failed',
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

export type Candidate = Version & {
  holdsServed: boolean
  onReleaseBranch: boolean
  gate: 'gate_passed' | 'gate_failed' | undefined
  attempted: boolean
}
export type DeployFacts = { mode: SelfDeployMode; served: string; releases: Candidate[] }
export type DeployDecision =
  | { action: 'none'; reason: string }
  | (Version & { action: 'deploy' | 'gate' | 'trial' | 'blocked' | 'read_failed'; reason: string })

/** Releases arrive newest first. A pending gate never prevents a passed descendant from shipping. */
export function decideDeploy({ mode, served, releases }: DeployFacts): DeployDecision {
  if (mode === 'off') return { action: 'none', reason: 'off' }
  const eligible = releases.filter(
    (r) => r.commit !== served && r.holdsServed && r.onReleaseBranch && !r.attempted,
  )
  const passed = eligible.find((r) => r.gate === 'gate_passed')
  const pending = eligible
    .slice()
    .reverse()
    .find((r) => !r.gate)
  if (passed && mode === 'auto')
    return {
      action: 'deploy',
      tag: passed.tag,
      commit: passed.commit,
      reason: 'The staging gate passed on this commit',
    }
  if (pending)
    return {
      action: 'gate',
      tag: pending.tag,
      commit: pending.commit,
      reason: 'Check the release on staging',
    }
  if (passed)
    return {
      action: 'trial',
      tag: passed.tag,
      commit: passed.commit,
      reason: 'The staging gate passed. Trial mode keeps production unchanged',
    }
  const newest = releases[0]
  if (!newest || newest.commit === served)
    return { action: 'none', reason: newest ? 'served' : 'no_release' }
  if (newest.gate === 'gate_failed' && !newest.attempted)
    return { action: 'none', reason: 'gate_failed' }
  return {
    action: 'blocked',
    tag: newest.tag,
    commit: newest.commit,
    reason: newest.attempted
      ? 'A deploy already ran for this commit'
      : newest.holdsServed
        ? 'The tagged commit is not on the release branch'
        : 'The release is older or its history diverged from production',
  }
}

/** A systemd unit name for the tag's deploy: what a unit name cannot hold becomes `_`. */
export const unitName = (tag: string) =>
  `aifactory-self-deploy-${tag.replace(/[^A-Za-z0-9:_.-]/g, '_')}`
