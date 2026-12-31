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
  gate: 'gate_passed' | 'gate_failed' | undefined
  attempted: boolean
  /** When its staging gate passed, for a release whose gate passed. */
  passedAt?: Date
}
/** A task in one of `BUSY_STAGES`: a deploy's drain would kill its run. */
export type BusyTask = { id: number; stage: TaskStage }
export type DeployFacts = {
  mode: SelfDeployMode
  served: string
  releases: Candidate[]
  /** The tasks in a busy stage now (#1933). */
  busy: BusyTask[]
  now: Date
  /** How long the oldest undeployed passed release may wait for the busy runs: the longest run limit. */
  waitLimitMs: number
}
export type DeployDecision =
  | { action: 'none'; reason: string }
  | (Version & { action: 'deploy' | 'gate' | 'trial' | 'blocked' | 'read_failed'; reason: string })
  | (Version & { action: 'waiting'; reason: string; tasks: number[] })

/**
 * Releases arrive newest first. A pending gate never prevents a passed descendant from shipping. A passed release
 * waits while a task is in a busy stage, since the deploy's drain would kill its run (#1933), until the oldest
 * undeployed passed release has waited `waitLimitMs`; meanwhile newer releases are gated and replace it.
 */
export function decideDeploy({
  mode,
  served,
  releases,
  busy,
  now,
  waitLimitMs,
}: DeployFacts): DeployDecision {
  if (mode === 'off') return { action: 'none', reason: 'off' }
  const eligible = releases.filter((r) => r.commit !== served && r.holdsServed && !r.attempted)
  const passed = eligible.find((r) => r.gate === 'gate_passed')
  const pending = eligible
    .slice()
    .reverse()
    .find((r) => !r.gate)
  const passedTimes = eligible.flatMap((r) =>
    r.gate === 'gate_passed' && r.passedAt ? [r.passedAt.getTime()] : [],
  )
  const since = passedTimes.length ? Math.min(...passedTimes) : undefined
  const waited = since === undefined ? 0 : now.getTime() - since
  const waits = busy.length > 0 && waited < waitLimitMs
  if (passed && mode === 'auto' && !waits)
    return {
      action: 'deploy',
      tag: passed.tag,
      commit: passed.commit,
      reason: busy.length
        ? `The staging gate passed on this commit, and the deploy waited ${Math.round(waited / 60_000)} min for runs, its limit`
        : 'The staging gate passed on this commit',
    }
  if (pending)
    return {
      action: 'gate',
      tag: pending.tag,
      commit: pending.commit,
      reason: 'Check the release on staging',
    }
  if (passed && mode === 'auto') {
    const tasks = busy.map((t) => t.id)
    return {
      action: 'waiting',
      tag: passed.tag,
      commit: passed.commit,
      tasks,
      reason: `waiting_for_runs: tasks ${tasks.join(', ')} are in ${[...new Set(busy.map((t) => t.stage))].join(', ')}; deploys by ${new Date((since ?? now.getTime()) + waitLimitMs).toISOString()} at the latest`,
    }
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
      : 'The release is older or its history diverged from production',
  }
}

/** A systemd unit name for the tag's deploy: what a unit name cannot hold becomes `_`. */
export const unitName = (tag: string) =>
  `loopfactory-self-deploy-${tag.replace(/[^A-Za-z0-9:_.-]/g, '_')}`
