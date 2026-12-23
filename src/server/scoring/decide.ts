import { createHash } from 'node:crypto'

import { judgesTask, scorerOf, type ScoredRole, type Scorer, type ScorerKey } from './scorers'

/** Pure: which passes are judged and which failures are due a proposal. It reads nothing. */

const DAY_MS = 24 * 60 * 60_000

/** A pass is judged once it has been finished this long, so a pass still being recorded is never read. */
export const SETTLE_MS = 30 * 60_000
/** A pass older than this is never judged: its verdict would say nothing about the agent as it is now. */
export const JUDGE_WINDOW_MS = 7 * DAY_MS
/** The most verdicts one pass of the cron records, and how many passes it makes an hour. */
export const PER_PASS = 10
export const PASSES_PER_HOUR = 6
/** How many of a pass's verdicts a requested backfill takes before the hourly sample gets its turn. */
export const BACKFILL_FIRST = 5
/** Failures of one scorer and role that nobody proposed for yet: this many are due a proposal at once. */
export const FAILURES_DUE = 10
/** Fewer failures are due only once the oldest waited this long, and never fewer than `FAILURES_MIN`. */
export const FAILURES_AGE_MS = 7 * DAY_MS
export const FAILURES_MIN = 3
/** The most verdicts one proposal lists. */
export const PROPOSAL_MAX = 25
/** In `trial` a group gets one recorded proposal in this long, since nothing marks its verdicts as covered. */
export const TRIAL_REPEAT_MS = 7 * DAY_MS

/** The sample rate, a whole percentage from 0 to 100; anything else is an error, not a default. */
export function sampleRate(env: NodeJS.ProcessEnv): number {
  const raw = env.FACTORY_SCORER_SAMPLE
  if (raw === undefined || raw === '') return 10
  const rate = Number(raw)
  if (!Number.isInteger(rate) || rate < 0 || rate > 100) {
    throw new Error(`FACTORY_SCORER_SAMPLE must be a whole number from 0 to 100, got ${raw}`)
  }
  return rate
}

/**
 * Whether a scorer judges a pass at `rate` percent. It depends only on the pass and the scorer, so every pass
 * of the cron picks the same passes and a pass left out is never picked later by chance.
 */
export function sampled(runId: number, scorer: ScorerKey, rate: number): boolean {
  if (rate <= 0) return false
  if (rate >= 100) return true
  const digest = createHash('sha256').update(`${runId}:${scorer}`).digest()
  return digest.readUInt32BE(0) % 100 < rate
}

/** A failed verdict no proposal covers yet. */
export type OpenFailure = { id: number; scorer: ScorerKey; role: ScoredRole; at: Date }

export type GroupFacts = {
  scorer: ScorerKey
  role: ScoredRole
  /** The issue the last proposal of this scorer and role filed: open, closed (null) or not read. */
  openIssue: { number: number } | null | 'unread'
  /** When a `trial` proposal was last recorded for it. */
  lastTrialAt: Date | null
}

export type GroupDecision =
  | {
      action: 'propose'
      scorer: ScorerKey
      role: ScoredRole
      verdictIds: number[]
      /** The mode the proposal is recorded in: `trial` for a scorer not yet calibrated, whatever the pass's. */
      mode: 'trial' | 'auto'
    }
  | { action: 'wait'; scorer: ScorerKey; role: ScoredRole; reason: WaitReason }

export type WaitReason = 'too_few' | 'issue_open' | 'issue_unread' | 'trial_recorded'

const key = (scorer: string, role: string) => `${scorer}:${role}`

/** Whether the failures of one group are enough: many at once, or a few that waited long. */
function enough(failures: readonly OpenFailure[], now: Date): boolean {
  if (failures.length >= FAILURES_DUE) return true
  if (failures.length < FAILURES_MIN) return false
  const oldest = Math.min(...failures.map((f) => f.at.getTime()))
  return now.getTime() - oldest >= FAILURES_AGE_MS
}

/** The mode a scorer's proposals are recorded in: a scorer not calibrated yet (#1235) never files one. */
export const proposalMode = (scorer: ScorerKey, mode: 'trial' | 'auto'): 'trial' | 'auto' =>
  scorerOf(scorer)?.calibrated === false ? 'trial' : mode

/**
 * One decision for each scorer and role that has open failures. A group whose last issue is still open, or
 * could not be read, waits: a second proposal for it would ask for the same change twice. A scorer that is not
 * calibrated is decided as in `trial`.
 */
export function decideGroups(
  failures: readonly OpenFailure[],
  facts: readonly GroupFacts[],
  passMode: 'trial' | 'auto',
  now: Date,
): GroupDecision[] {
  const groups = new Map<string, OpenFailure[]>()
  for (const failure of failures) {
    const k = key(failure.scorer, failure.role)
    groups.set(k, [...(groups.get(k) ?? []), failure])
  }
  return [...groups.values()].map((group): GroupDecision => {
    const { scorer, role } = group[0]!
    const mode = proposalMode(scorer, passMode)
    const wait = (reason: WaitReason): GroupDecision => ({ action: 'wait', scorer, role, reason })
    if (!enough(group, now)) return wait('too_few')
    const fact = facts.find((f) => f.scorer === scorer && f.role === role)
    if (fact?.openIssue === 'unread') return wait('issue_unread')
    if (fact?.openIssue) return wait('issue_open')
    if (
      mode === 'trial' &&
      fact?.lastTrialAt &&
      now.getTime() - fact.lastTrialAt.getTime() < TRIAL_REPEAT_MS
    ) {
      return wait('trial_recorded')
    }
    const verdictIds = group
      .map((f) => f.id)
      .sort((a, b) => a - b)
      .slice(0, PROPOSAL_MAX)
    return { action: 'propose', scorer, role, verdictIds, mode }
  })
}

/** The signature a proposal is filed under: its scorer, its role and the oldest verdict it lists. */
export const proposalSignature = (scorer: ScorerKey, role: ScoredRole, verdictIds: number[]) =>
  `self-improve:${scorer}:${role}:${Math.min(...verdictIds)}`

/**
 * A finished pass a scorer may judge. `finishedTask` marks the first builder pass of a task that finished in the
 * period and settled: the one pass a scorer of a whole task (#1236) records its verdict on, so a task gets one
 * verdict. `taskOnly` marks such a pass that ran before the period: only a scorer of a task takes it.
 */
export type JudgeablePass = {
  runId: number
  role: ScoredRole
  finishedTask?: boolean
  taskOnly?: boolean
}
export type Pair = { runId: number; role: ScoredRole; scorer: ScorerKey }

type Selecting = Pick<Scorer, 'key' | 'roles' | 'subject'>

/**
 * Whether a scorer may judge a pass at all: its role, and for a scorer of a task, the task's own pass; a scorer of
 * a pass never takes one that ran before the period.
 */
const takes = (scorer: Selecting, pass: JudgeablePass) =>
  scorer.roles.includes(pass.role) &&
  (judgesTask(scorer) ? pass.finishedTask === true : pass.taskOnly !== true)

/**
 * The pairs of pass and scorer left to judge: every scorer of the pass's role that samples it and has no verdict
 * on it yet, in the order the passes came in. A scorer of a task takes only the pass that stands for a finished
 * task, so the sample, the backfill and the funnel count tasks for it.
 */
export function pairsToJudge(
  passes: readonly JudgeablePass[],
  scorers: readonly Selecting[],
  judged: ReadonlySet<string>,
  rate: (scorer: ScorerKey) => number,
): Pair[] {
  const pairs: Pair[] = []
  for (const pass of passes) {
    for (const scorer of scorers) {
      if (!takes(scorer, pass)) continue
      if (!sampled(pass.runId, scorer.key, rate(scorer.key))) continue
      if (judged.has(pairKey(pass.runId, scorer.key))) continue
      pairs.push({ runId: pass.runId, role: pass.role, scorer: scorer.key })
    }
  }
  return pairs
}

export const pairKey = (runId: number, scorer: string) => `${runId}:${scorer}`

/** What judging the passes of a period again would do, before anything runs. */
export type BackfillPreview = {
  /** Pairs of the period that already have a verdict. */
  already: number
  /** Pairs this request would judge. */
  adds: number
  /** Pairs the sample leaves without a verdict. */
  remaining: number
}

/**
 * What a backfill of one scorer at `sample` percent adds over the passes of a period: every pass of a role the
 * scorer judges is a pair; one with a verdict is `already`, one the sample takes is added, the rest remain.
 */
export function backfillPreview(
  passes: readonly JudgeablePass[],
  judged: ReadonlySet<string>,
  scorer: Selecting,
  sample: number,
): BackfillPreview {
  const own = passes.filter((pass) => takes(scorer, pass))
  const already = own.filter((pass) => judged.has(pairKey(pass.runId, scorer.key))).length
  const adds = pairsToJudge(own, [scorer], judged, () => sample).length
  return { already, adds, remaining: own.length - already - adds }
}
