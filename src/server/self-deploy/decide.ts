/**
 * Whether production moves to a release of the factory's own repository (#1188). Pure: `facts.ts` reads what
 * these functions decide over, and `apply.ts` does what they say.
 */
import type { CoordinatorMode } from '../coordinator/mode'
import type { TaskStage } from '../db/schema'
import type { RoundState } from '../release-check/decide'

/** `off`, `trial` (decide and record, deploy nothing) or `auto`: the coordinator's three modes. */
export type SelfDeployMode = CoordinatorMode

/**
 * The stages in which a task holds a sandbox, a push or a pull request: a restart of the workers would stop it, so
 * nothing deploys while one is in them.
 */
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

export type DeployFacts = {
  mode: SelfDeployMode
  /** The newest published release of the repository, with the commit its tag points at; null with none. */
  release: { tag: string; commit: string } | null
  /** How the release's release check round ended, `running` while it runs, null when it has none. */
  round: RoundState | null
  /** The commit production's build serves, null when it does not say. */
  served: string | null
  /**
   * Whether the served commit already holds the release's commit in its history (the release is not newer); null
   * when it could not be told.
   */
  servedHoldsRelease: boolean | null
  /** The tasks in a `BUSY_STAGES` stage. */
  busyTasks: number[]
  /** An attempt's transient unit has not reported yet. */
  deploying: boolean
  /** A deploy of the release's tag already ran (`ENDED_OUTCOMES`). */
  attempted: boolean
}

export type DeployDecision =
  | { action: 'none'; reason: 'off' | 'deploying' | 'no_release' | 'served' }
  | { action: 'blocked' | 'wait' | 'trial' | 'deploy'; tag: string; commit: string; reason: string }

const short = (sha: string) => sha.slice(0, 12)

/**
 * What a pass does. Only the newest release counts: an older one, even with a passed round, is never deployed, and
 * neither is a release production already serves or holds. A release is deployed only once its own round passed,
 * and only while no task is in a busy stage.
 */
export function decideDeploy(facts: DeployFacts): DeployDecision {
  if (facts.mode === 'off') return { action: 'none', reason: 'off' }
  if (facts.deploying) return { action: 'none', reason: 'deploying' }
  const release = facts.release
  if (!release) return { action: 'none', reason: 'no_release' }
  if (facts.served === release.commit) return { action: 'none', reason: 'served' }
  const { tag, commit } = release
  const blocked = (reason: string): DeployDecision => ({ action: 'blocked', tag, commit, reason })
  if (facts.round === null) return blocked(`${tag} has no release check round`)
  if (facts.round === 'running')
    return blocked(`the release check round of ${tag} is still running`)
  if (facts.round !== 'passed')
    return blocked(`the release check round of ${tag} ended ${facts.round}, not passed`)
  if (facts.served === null)
    return blocked('production does not say which commit it serves, so it cannot be told older')
  if (facts.servedHoldsRelease === null)
    return blocked(
      `whether ${short(facts.served)} already holds ${tag} (${short(commit)}) could not be read`,
    )
  if (facts.servedHoldsRelease)
    return blocked(
      `${tag} (${short(commit)}) is not newer than the commit production serves (${short(facts.served)})`,
    )
  if (facts.attempted)
    return blocked(
      `a deploy of ${tag} already ran and did not stay; only a person deploys it again`,
    )
  if (facts.busyTasks.length > 0)
    return {
      action: 'wait',
      tag,
      commit,
      reason: `tasks ${facts.busyTasks.map((id) => `#${id}`).join(', ')} are running; the deploy waits for the next pass`,
    }
  if (facts.mode === 'trial')
    return { action: 'trial', tag, commit, reason: `trial: ${tag} would be deployed` }
  return {
    action: 'deploy',
    tag,
    commit,
    reason: `the release check round of ${tag} passed`,
  }
}

/** The row a decision that deployed nothing leaves, or nothing when it repeats the newest row of the tag. */
export function recordable(
  decision: DeployDecision,
  newest: { tag: string; outcome: AttemptOutcome; reason: string } | undefined,
): { outcome: 'blocked' | 'waiting' | 'trial'; reason: string } | undefined {
  if (decision.action === 'none' || decision.action === 'deploy') return undefined
  const outcome =
    decision.action === 'wait' ? 'waiting' : decision.action === 'blocked' ? 'blocked' : 'trial'
  if (newest && newest.tag === decision.tag && newest.outcome === outcome) {
    // A wait names the tasks of the pass; a new list of them is the same wait.
    if (outcome === 'waiting' || newest.reason === decision.reason) return undefined
  }
  return { outcome, reason: decision.reason }
}

/** A systemd unit name for the tag's deploy: what a unit name cannot hold becomes `_`. */
export const unitName = (tag: string) =>
  `aifactory-self-deploy-${tag.replace(/[^A-Za-z0-9:_.-]/g, '_')}`
