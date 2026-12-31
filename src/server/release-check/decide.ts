/**
 * What release check does with a release, a journey and a finding. Pure: `facts.ts` reads what these
 * functions decide over, and `apply.ts` does what they say.
 */
import type { CoordinatorMode } from '../coordinator/mode'
import { admit, type ProviderPause } from '../factory/provider-pause'

/** `off`, `trial` (run the round and fill the board, file nothing) or `auto`: the coordinator's three modes. */
export type ReleaseCheckMode = CoordinatorMode

/** The most issues one round files; what else it reproduced waits on the board for the owner. */
export const MAX_ISSUES_PER_ROUND = 5

/**
 * How long a round may run. One older than this was left by a job that stopped for good: it ends as
 * `incomplete`, so the next release is not held behind it.
 */
export const ROUND_LIMIT_MS = 6 * 60 * 60_000

/** Whether a running round that started at `startedAt` is past its limit at `now`. */
export const roundExpired = (startedAt: Date, now: Date): boolean =>
  now.getTime() - startedAt.getTime() > ROUND_LIMIT_MS

/** How bad a finding is for the person using the product, worst first. */
export const SEVERITIES = ['blocker', 'high', 'medium', 'low'] as const
export type Severity = (typeof SEVERITIES)[number]

/** `incomplete` is a round that found nothing but could not say so of every journey. */
export const ROUND_STATES = ['running', 'passed', 'found', 'incomplete', 'blocked'] as const
export type RoundState = (typeof ROUND_STATES)[number]

export type PreflightFailure = {
  step:
    'provider' | 'quota' | 'deploy' | 'health' | 'setup' | 'repositories' | 'canary' | 'preflight'
  reason: string
}

/**
 * Only the step is stable across releases, task numbers and provider errors. A provider pause or an agent's quota
 * is a wait, not something wrong with staging, so neither files an issue.
 */
export function environmentSignature(mode: ReleaseCheckMode, step: PreflightFailure['step']) {
  return mode === 'auto' && step !== 'provider' && step !== 'quota'
    ? `release-check:environment:${step}`
    : undefined
}

/** How long a round stopped by its agents' quota waits when the quota gave no reset time it could read. */
export const QUOTA_RETRY_MS = 60 * 60_000

/**
 * Until when no round opens after an agent's quota stopped one: the reset the quota gave, when it is still ahead,
 * or `QUOTA_RETRY_MS` from now.
 */
export function quotaPauseUntil(resumesAt: string | undefined, now: Date): Date {
  const reset = resumesAt ? Date.parse(resumesAt) : Number.NaN
  return reset > now.getTime() ? new Date(reset) : new Date(now.getTime() + QUOTA_RETRY_MS)
}

/** `unknown` is a journey whose agent did not answer: nobody saw it pass or fail. */
export const JOURNEY_STATES = ['planned', 'running', 'passed', 'failed', 'unknown'] as const
export type JourneyState = (typeof JOURNEY_STATES)[number]

/**
 * Where a finding is. `found` is what one agent saw; a second agent's pass makes it `reproduced` or
 * `not_reproduced`. A reproduced one is `filed` (its issue is open), `duplicate` (an open issue already says it)
 * or `held` (the round reached its limit). `verified` is a filed one a later round no longer sees, and
 * `reopened` one it still does.
 */
export const FINDING_STATES = [
  'found',
  'not_reproduced',
  'reproduced',
  'filed',
  'duplicate',
  'held',
  'verified',
  'reopened',
] as const
export type FindingState = (typeof FINDING_STATES)[number]

export type FindingEvent =
  'reproduced' | 'not_reproduced' | 'filed' | 'duplicate' | 'held' | 'gone' | 'still_there'

const FINDING_STEPS: Record<FindingState, Partial<Record<FindingEvent, FindingState>>> = {
  found: { reproduced: 'reproduced', not_reproduced: 'not_reproduced' },
  not_reproduced: {},
  reproduced: { filed: 'filed', duplicate: 'duplicate', held: 'held' },
  // The owner, or a later round with room, may still file what a round held.
  held: { filed: 'filed', duplicate: 'duplicate' },
  filed: { gone: 'verified', still_there: 'reopened' },
  duplicate: {},
  verified: { still_there: 'reopened' },
  reopened: { gone: 'verified', still_there: 'reopened' },
}

/** The state a finding moves to, or `undefined` when its state does not take the event. */
export function nextFindingState(
  state: FindingState,
  event: FindingEvent,
): FindingState | undefined {
  return FINDING_STEPS[state][event]
}

/**
 * A release a round could test: its tag and when it was published. Its commit is read only for the release a
 * round opens for, so a pass does not ask GitHub for the commit of every release.
 */
export type Release = { tag: string; at: Date }

export type RoundFacts = {
  mode: ReleaseCheckMode
  /** The address of the staging panel, or nothing when no staging is configured. */
  stagingUrl: string | undefined
  /**
   * The repository's published releases, in any order, whoever made them (#1190): no draft, no pre-release
   * and no `pre/` tag.
   */
  releases: Release[]
  /** Only a non-blocked attempt counts as tested. */
  tested: string[]
  blocked: string[]
  pause: ProviderPause | null
  /** The wait after a round whose agents hit their quota (#1558), or nothing. */
  quotaPause: ProviderPause | null
  now: Date
  /** A round of the repository has not ended. */
  running: boolean
}

export type RoundDecision =
  | { action: 'start'; release: Release; skipped: string[]; pauseReason?: string }
  | {
      action: 'none'
      reason:
        | 'off'
        | 'no_staging'
        | 'no_release'
        | 'tested'
        | 'round_running'
        | 'provider_paused'
        | 'quota_paused'
    }

/**
 * Whether a round starts, and for which release. Only the newest release is tested: the ones published since
 * the last round and never tested are named as `skipped`, since their changes are in the newest. While the agents'
 * quota pause holds, no round opens.
 */
export function decideRound(facts: RoundFacts): RoundDecision {
  if (facts.mode === 'off') return { action: 'none', reason: 'off' }
  if (!facts.stagingUrl) return { action: 'none', reason: 'no_staging' }
  const newestFirst = [...facts.releases].sort((a, b) => b.at.getTime() - a.at.getTime())
  const newest = newestFirst[0]
  if (!newest) return { action: 'none', reason: 'no_release' }
  if (facts.tested.includes(newest.tag)) return { action: 'none', reason: 'tested' }
  if (facts.running) return { action: 'none', reason: 'round_running' }
  // The agents' quota is not back: a round now would only stop again, so the tag waits, untested.
  if (admit(facts.quotaPause, facts.now).kind === 'wait')
    return { action: 'none', reason: 'quota_paused' }
  const skipped: string[] = []
  for (const release of newestFirst.slice(1)) {
    if (facts.tested.includes(release.tag)) break
    skipped.push(release.tag)
  }
  const admission = admit(facts.pause, facts.now)
  if (admission.kind === 'wait') {
    if (facts.blocked.includes(newest.tag)) return { action: 'none', reason: 'provider_paused' }
    return { action: 'start', release: newest, skipped, pauseReason: admission.reason }
  }
  return { action: 'start', release: newest, skipped }
}

export function incompleteReason(
  journeys: readonly { journey: string; state: JourneyState; observed: string | null }[],
) {
  const unknown = journeys.filter((j) => j.state === 'unknown')
  const cause = unknown.find((j) => j.observed?.trim())?.observed ?? 'No observation was recorded.'
  return `Unknown journeys: ${unknown.map((j) => j.journey).join(', ')}. ${cause}`
}

export type RoundProgress = {
  journeys: readonly JourneyState[]
  findings: readonly FindingState[]
  /** The exploration ended, or the round has none. */
  explored: boolean
}

/**
 * Where a round is. It runs while a journey has not ended, the exploration has not, or a finding still waits
 * for its second pass or for the decision over its issue. A failed journey is a finding of its own, so a round
 * with one is `found` even when nothing else was. A round that found nothing is `passed` only when every
 * journey was seen to pass.
 */
export function roundState(progress: RoundProgress): RoundState {
  const open =
    !progress.explored ||
    progress.journeys.some((state) => state === 'planned' || state === 'running') ||
    progress.findings.some((state) => state === 'found' || state === 'reproduced')
  if (open) return 'running'
  const real = progress.findings.some((state) => state !== 'not_reproduced')
  if (real || progress.journeys.includes('failed')) return 'found'
  return progress.journeys.includes('unknown') ? 'incomplete' : 'passed'
}

export type ReproducedFinding = {
  id: number
  severity: Severity
  /** The claim produced by `findingSignature` for `fileOnce`. */
  signature: string
  /** An open issue that already says this, read before deciding. */
  openIssue?: number
}

export type Filing =
  | { id: number; action: 'file'; labels: string[] }
  | { id: number; action: 'duplicate'; issueNumber: number }
  | { id: number; action: 'hold' }

/** The labels of an issue release check files. Only `auto` hands it to the factory. */
export const filedLabels = (mode: ReleaseCheckMode): string[] =>
  mode === 'auto' ? ['release-check', 'bug', 'factory'] : ['release-check', 'bug']

/**
 * Each signature gets one decision, represented by its worst finding. Only new issues count toward
 * `MAX_ISSUES_PER_ROUND`, including those already filed this round. Trial holds new findings on the board.
 */
export function decideFilings(
  mode: ReleaseCheckMode,
  reproduced: ReproducedFinding[],
  alreadyFiled: number,
): Filing[] {
  const worstFirst = [...reproduced].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.id - b.id,
  )
  let room = Math.max(0, MAX_ISSUES_PER_ROUND - alreadyFiled)
  const groups = new Map<string, ReproducedFinding>()
  for (const finding of worstFirst) {
    if (!groups.has(finding.signature)) groups.set(finding.signature, finding)
  }
  return [...groups.values()].map((finding): Filing => {
    if (finding.openIssue !== undefined) {
      return { id: finding.id, action: 'duplicate', issueNumber: finding.openIssue }
    }
    if (mode !== 'auto' || room === 0) {
      return { id: finding.id, action: 'hold' }
    }
    room -= 1
    return { id: finding.id, action: 'file', labels: filedLabels(mode) }
  })
}

export const SYMPTOMS = [
  'task_never_starts',
  'no_answer_from_chat',
  'page_error',
  'wrong_state_shown',
  'missing_prerequisite',
  'other',
] as const
export type Symptom = (typeof SYMPTOMS)[number]

/** Keep the page route, without a staging host, query, fragment or instance-specific identifiers. */
export function pageSurface(value: string): string | undefined {
  if (!/^(?:https?:\/\/|\/(?!\/))/i.test(value)) return undefined
  try {
    const path = new URL(value, 'https://staging.invalid').pathname.replace(/\/+$/, '') || '/'
    return path
      .replace(/^\/(tasks|plans|chat|code)\/[^/]+/, '/$1/[id]')
      .replace(/^\/repositories\/[^/]+\/[^/]+/, '/repositories/[owner]/[name]')
  } catch {
    return undefined
  }
}

/** The role exploration findings are filed under. */
export const EXPLORER = 'explorer'

export function findingSignature(source: string, symptom: Symptom, surface: string): string {
  return source === EXPLORER
    ? `release-check:${symptom}:${surface}`
    : `release-check:${source}:${symptom}`
}

/** A finding an earlier round filed, and what GitHub says of its issue now. */
export type FiledBefore = {
  id: number
  signature: string
  /** The journey or role it was seen in. */
  source: string
  state: 'filed' | 'verified' | 'reopened'
  issueClosed: boolean
}

export type Verification = { id: number; event: 'gone' | 'still_there' }

/** Only a closed finding that can still move to verified needs a dedicated pass. */
export function needsReplay(finding: FiledBefore, reproduced: readonly string[]) {
  return (
    finding.issueClosed &&
    nextFindingState(finding.state, 'gone') !== undefined &&
    !reproduced.includes(finding.signature)
  )
}

/** Recurrence takes precedence. Only the finding's own replay can establish that it is gone. */
export function decideVerifications(
  before: readonly FiledBefore[],
  round: {
    reproduced: readonly string[]
    contained: ReadonlySet<number>
    passed: ReadonlySet<number>
  },
): Verification[] {
  const verdicts: Verification[] = []
  for (const finding of before) {
    if (!finding.issueClosed || !round.contained.has(finding.id)) continue
    const seen = round.reproduced.includes(finding.signature)
    const event = seen ? 'still_there' : round.passed.has(finding.id) ? 'gone' : undefined
    if (event && nextFindingState(finding.state, event)) verdicts.push({ id: finding.id, event })
  }
  return verdicts
}

/** An issue of a test repository as a round reads it back after it ended. */
export type TestIssue = {
  number: number
  labels: readonly string[]
  /** `listIssuesSince` always says it; an issue that does not is not known to be open. */
  state?: 'open' | 'closed'
  createdAt: Date
}

/**
 * The issues a round started on a test repository and left open (#1927): open, labelled `factory`, opened between
 * the round's start and `until` (when its cleanup began), and not an issue release check filed itself. Closing them
 * cancels their tasks on staging (`ingest/withdraw.ts`), so no task stays waiting on a question nobody answers.
 */
export function startedIssues(
  issues: readonly TestIssue[],
  since: Date,
  until: Date,
): readonly number[] {
  return issues
    .filter(
      (issue) =>
        issue.state === 'open' &&
        issue.labels.includes('factory') &&
        !issue.labels.includes('release-check') &&
        issue.createdAt.getTime() >= since.getTime() &&
        issue.createdAt.getTime() <= until.getTime(),
    )
    .map((issue) => issue.number)
}
