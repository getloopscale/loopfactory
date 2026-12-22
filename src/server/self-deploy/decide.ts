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
  /** The newest published release of the repository, with the commit its tag points at now; null with none. */
  release: { tag: string; commit: string } | null
  /**
   * The release check round of that tag: how it ended (`running` while it runs) and the commit it tested. Null when
   * the tag has none.
   */
  round: { state: RoundState; sha: string } | null
  /** The commit production's build serves, null when it does not say. */
  served: string | null
  /**
   * Whether the release's commit holds the served commit in its history, so deploying it loses nothing production
   * serves; false for a release that is older or whose history diverged, null when it could not be read.
   */
  releaseHoldsServed: boolean | null
  /**
   * The newest older release whose round passed, when one came out after what production serves: only the newest
   * release counts, so it is never deployed and its row says why. Null with none.
   */
  skipped: { tag: string; commit: string } | null
  /** The tasks in a `BUSY_STAGES` stage. */
  busyTasks: number[]
  /** An attempt's transient unit has not reported yet. */
  deploying: boolean
  /** A deploy of the release's tag already ran (`ENDED_OUTCOMES`). */
  attempted: boolean
}

export type Blocked = { action: 'blocked'; tag: string; commit: string; reason: string }

export type DeployDecision =
  | { action: 'none'; reason: 'off' | 'deploying' | 'no_release' | 'served' }
  | Blocked
  | { action: 'wait' | 'trial' | 'deploy'; tag: string; commit: string; reason: string }

const short = (sha: string) => sha.slice(0, 12)

/**
 * What a pass does. Only the newest release counts: an older one, even with a passed round, is never deployed, and
 * neither is a release production already serves, nor one whose history does not hold what production serves. A
 * release is deployed only once its own round passed on the commit its tag points at now, and only while no task is
 * in a busy stage.
 */
export function decideDeploy(facts: DeployFacts): DeployDecision {
  if (facts.mode === 'off') return { action: 'none', reason: 'off' }
  if (facts.deploying) return { action: 'none', reason: 'deploying' }
  const release = facts.release
  if (!release) return { action: 'none', reason: 'no_release' }
  if (facts.served === release.commit) return { action: 'none', reason: 'served' }
  const { tag, commit } = release
  const blocked = (reason: string): Blocked => ({ action: 'blocked', tag, commit, reason })
  const round = facts.round
  if (round === null) return blocked(`${tag} has no release check round`)
  if (round.state === 'running')
    return blocked(`the release check round of ${tag} is still running`)
  if (round.state !== 'passed')
    return blocked(`the release check round of ${tag} ended ${round.state}, not passed`)
  if (round.sha !== commit)
    return blocked(
      `${tag} points at ${short(commit)}, but its release check round passed on ${short(round.sha)}`,
    )
  if (facts.served === null)
    return blocked('production does not say which commit it serves, so it cannot be told older')
  if (facts.releaseHoldsServed === null)
    return blocked(
      `whether ${tag} (${short(commit)}) holds the commit production serves (${short(facts.served)}) could not be read`,
    )
  if (!facts.releaseHoldsServed)
    return blocked(
      `${tag} (${short(commit)}) does not hold the commit production serves (${short(facts.served)}): it is older or its history diverged`,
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

/** Why an older release whose round passed is not deployed, or nothing when there is none. */
export function decideSkipped(facts: DeployFacts): Blocked | undefined {
  if (facts.mode === 'off' || !facts.skipped || !facts.release) return undefined
  if (facts.served === facts.skipped.commit) return undefined
  return {
    action: 'blocked',
    tag: facts.skipped.tag,
    commit: facts.skipped.commit,
    reason: `its release check round passed, but ${facts.release.tag} came after it: only the newest release is deployed`,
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
