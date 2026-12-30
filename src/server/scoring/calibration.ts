import { NO_TIME_LEFT } from '../factory/failure-reasons'
import { AGENT_OUT_OF_TIME, CALIBRATION_SIGNALS, type CalibrationSignal } from '../../shared/panel'

import { failed, isScoredRole, labelOf, type Scorer } from './scorers'

/**
 * The calibration of a judge (#1235): a person labels passes with the scorer's own labels, the judge reads the same
 * passes, and the two are compared. Pure: it reads and writes nothing. A judge whose failures are not trusted
 * still judges; only the filing of its proposals waits (`apply.ts`).
 */

/** The share of the passes a person failed that the judge may pass before it is not calibrated, by default. */
export const DEFAULT_FALSE_PASS_MAX = 0.2

/** The most entries one pass of the cron judges for calibration, on top of the sample. */
export const CALIBRATION_PER_PASS = 10

/** Why a label cannot be stored, or undefined when it can. */
export type LabelProblem = 'role' | 'label'

/**
 * A person may label a pass of a role the scorer judges, and only with one of its judged labels: the label that
 * says the judge could not tell says nothing to compare a judge with.
 */
export function labelProblem(
  scorer: Scorer,
  role: string,
  label: string,
): LabelProblem | undefined {
  if (!(scorer.roles as readonly string[]).includes(role)) return 'role'
  const found = labelOf(scorer, label)
  if (!found || !found.judged) return 'label'
  return undefined
}

/** One entry of a calibration run: the person's label and, once asked, what the judge answered. */
export type CalibrationEntry = {
  humanLabel: string
  /** null until the judge was asked; `error` for an answer that did not read. */
  outcome: 'judged' | 'error' | null
  judgeLabel: string | null
}

export type Agreement = {
  entries: number
  /** Entries the judge answered with a label of its own, and the ones it gave no answer that reads. */
  answered: number
  invalid: number
  /** Answered entries whose label says the judge could not tell, and the ones with a judged label of the scorer. */
  abstained: number
  usable: number
  /** Entries whose judge label is the person's. */
  exact: number
  /** Entries where the judge passed what the person passed, or failed what the person failed. */
  passFail: number
  /** Entries the person failed, and the ones of them the judge passed. */
  humanFailed: number
  falsePasses: number
  /** Abstentions on a pass the person failed: the status counts each as a false pass. */
  abstainedOnFailed: number
  exactRate: number | null
  passFailRate: number | null
  /** `falsePasses / humanFailed`; null when the person failed nothing. */
  falsePassRate: number | null
  /**
   * `humanFailed / entries`: the share of failures in the set (#1826). A run draws the failures apart from the passes,
   * so the set is not the production mix, and its exact and pass-fail rates are read beside it.
   */
  prevalence: number | null
}

const share = (part: number, whole: number) => (whole === 0 ? null : part / whole)

/**
 * The highest share of its verdicts a judge may abstain on and still file. LoopTrace leaves an abstention out of
 * the false pass rate, so a judge that abstains on the hard passes would look better than it is. This is a policy
 * of the factory, not a figure from the literature: abstentions may hide at most half of what the default false
 * pass limit (0.2) allows.
 */
export const ABSTENTION_MAX = 0.1

/**
 * How far a judge agrees with a person over a run's entries. An entry the judge did not answer, or answered that
 * it could not tell, agrees with nothing: it never raises a rate. A false pass is a pass a person failed and the
 * judge passed with a judged label.
 */
export function agreementOf(scorer: Scorer, entries: readonly CalibrationEntry[]): Agreement {
  let answered = 0
  let invalid = 0
  let abstained = 0
  let usable = 0
  let exact = 0
  let passFail = 0
  let humanFailed = 0
  let falsePasses = 0
  let abstainedOnFailed = 0
  for (const entry of entries) {
    const human = labelOf(scorer, entry.humanLabel)
    const judge =
      entry.outcome === 'judged' && entry.judgeLabel !== null
        ? labelOf(scorer, entry.judgeLabel)
        : undefined
    if (entry.outcome === 'judged') answered++
    if (entry.outcome === 'error') invalid++
    const personFailed = human !== undefined && failed(human)
    if (personFailed) humanFailed++
    if (judge && !judge.judged) abstained++
    if (judge && !judge.judged && personFailed) abstainedOnFailed++
    if (judge?.judged) usable++
    if (!human || !judge) continue
    if (judge.value === human.value) exact++
    if (!judge.judged) continue
    if (failed(judge) === personFailed) passFail++
    if (personFailed && !failed(judge)) falsePasses++
  }
  return {
    entries: entries.length,
    answered,
    invalid,
    abstained,
    usable,
    exact,
    passFail,
    humanFailed,
    falsePasses,
    abstainedOnFailed,
    exactRate: share(exact, entries.length),
    passFailRate: share(passFail, entries.length),
    falsePassRate: share(falsePasses, humanFailed),
    prevalence: share(humanFailed, entries.length),
  }
}

/**
 * Where a scorer's calibration stands: `never` with no completed run, `stale` when its model or instructions
 * changed since, `insufficient` when an entry got no judged label (no answer, or one that could not tell) or the
 * person failed no pass (no false-pass rate can be
 * told), `above_threshold` when the judge passed too many of the passes a person failed, `calibrated` otherwise.
 */
export type CalibrationStatus =
  'never' | 'stale' | 'insufficient' | 'above_threshold' | 'calibrated'

export type CompletedCalibration = {
  judgeModel: string
  fingerprint: string
  agreement: Agreement
}

export function calibrationStatus(
  latest: CompletedCalibration | undefined,
  current: { judgeModel: string; fingerprint: string },
  falsePassMax: number,
): CalibrationStatus {
  if (!latest) return 'never'
  if (latest.judgeModel !== current.judgeModel || latest.fingerprint !== current.fingerprint) {
    return 'stale'
  }
  const { agreement } = latest
  // Every entry needs an answer: an error or an entry not asked yet says nothing of the judge.
  if (agreement.entries === 0 || agreement.answered < agreement.entries) return 'insufficient'
  // A judge may abstain on at most `ABSTENTION_MAX` of the entries, as LoopTrace holds it (#1671).
  if (agreement.abstained / agreement.entries > ABSTENTION_MAX) return 'insufficient'
  if (agreement.humanFailed === 0) return 'insufficient'
  // An abstention on a pass a person failed may hide a false pass, so the limit counts it as one.
  const heldFalsePasses = agreement.falsePasses + agreement.abstainedOnFailed
  return heldFalsePasses / agreement.humanFailed > falsePassMax ? 'above_threshold' : 'calibrated'
}

/** Only a calibrated judge's failures are trusted to file an issue. */
export const trusted = (status: CalibrationStatus) => status === 'calibrated'

/**
 * The fewest labelled passes, a person's or an outcome's (#1659), a scorer needs before a first run is queued on its
 * own: fewer say too little of a judge to trust its failures.
 */
export const CALIBRATION_MIN_LABELS = 10

/**
 * The most entries one run copies: every person's label, then the outcome labels drawn by `drawCalibrationSet`. A
 * judge reads each entry, so the set an outcome grows every day is cut here rather than in the judge's bill.
 */
export const CALIBRATION_SET_MAX = 60

/** A label of the labelled set as a run draws it. */
export type DrawnLabel = { runId: number; source: string }

/**
 * The entries of a run (#1826): every person's label, then the outcome labels drawn by pass and fail, so a scorer
 * whose failures are rare still has enough of them to measure its false pass rate. Every failure, newest first, up to
 * half of `CALIBRATION_SET_MAX`, then passes, newest first, up to `CALIBRATION_SET_MAX` in all; room the passes leave
 * goes to more failures. Returned oldest pass first, with the failing and passing outcome labels it drew.
 */
export function drawCalibrationSet<T extends DrawnLabel>(
  labels: readonly T[],
  isFailing: (label: T) => boolean,
  max = CALIBRATION_SET_MAX,
): { set: T[]; drawnFailing: number; drawnPassing: number } {
  const newest = (a: T, b: T) => b.runId - a.runId
  const people = labels.filter((l) => l.source === 'person')
  const outcomes = labels.filter((l) => l.source === 'outcome').sort(newest)
  const failures = outcomes.filter(isFailing)
  const passes = outcomes.filter((l) => !isFailing(l))
  const room = Math.max(0, max - people.length)
  const firstFailures = Math.min(failures.length, Math.floor(max / 2), room)
  const drawnPassing = Math.min(passes.length, room - firstFailures)
  const drawnFailing = Math.min(failures.length, room - drawnPassing)
  const set = [
    ...people,
    ...failures.slice(0, drawnFailing),
    ...passes.slice(0, drawnPassing),
  ].sort((a, b) => a.runId - b.runId)
  return { set, drawnFailing, drawnPassing }
}

/**
 * Whether a scorer needs a new run on its own, with no run for its judge as it is now (another model or other
 * instructions, or no run at all): a labelled set when its last run was for another judge, or, for a scorer never
 * calibrated, `CALIBRATION_MIN_LABELS` labelled passes with at least one failure, since a set with none cannot
 * tell a false pass.
 */
export function rerunDue(input: {
  labels: number
  /** The labelled passes whose label is a failure. */
  failing: number
  latest: { judgeModel: string; fingerprint: string } | undefined
  current: { judgeModel: string; fingerprint: string }
}): boolean {
  const { labels, failing, latest, current } = input
  if (labels === 0) return false
  if (!latest) return labels >= CALIBRATION_MIN_LABELS && failing > 0
  return latest.judgeModel !== current.judgeModel || latest.fingerprint !== current.fingerprint
}

/** Why a pass is worth a person's label: it went badly in a way a judge should see. */
export const CANDIDATE_SIGNALS = CALIBRATION_SIGNALS
export type CandidateSignal = CalibrationSignal

/** A task with this many review passes went through more rounds than the work usually needs. */
export const MANY_REVIEW_ROUNDS = 3

/** Whether a failure's error says the agent ran out of time, as the coordinator reads it. */
export const outOfTime = (error: string) =>
  error.startsWith(NO_TIME_LEFT) || AGENT_OUT_OF_TIME.test(error)

/** The signals of one pass, in the order of `CANDIDATE_SIGNALS`. */
export function signalsOf(pass: {
  sentBack: boolean
  ok: boolean
  reviewRounds: number
  outOfTime: boolean
}): CandidateSignal[] {
  const on: Record<CandidateSignal, boolean> = {
    sent_back: pass.sentBack,
    error: !pass.ok,
    review_rounds: pass.reviewRounds >= MANY_REVIEW_ROUNDS,
    out_of_time: pass.outOfTime,
  }
  return CANDIDATE_SIGNALS.filter((signal) => on[signal])
}

/** A pass of a task as the candidates read it; a conversation or a quota stop is no pass a scorer judges. */
export type TaskPass = {
  runId: number
  taskId: number
  role: string
  at: Date
  conversation?: boolean
  quota?: boolean
}

/** Whether a scorer may judge the pass: not an answer to the owner, not a quota stop, of a role it scores. */
const eligible = (pass: TaskPass) => !pass.conversation && !pass.quota && isScoredRole(pass.role)

/**
 * Whether an `intake` event's detail is a send-back that stands: its decision is `request_changes`, a person's or
 * the factory's, and it was not withdrawn (`withdrawSendBack` marks the intake `withdrawn`).
 */
export function isSendBack(detail: unknown): boolean {
  const d = (detail ?? {}) as { decision?: unknown; withdrawn?: unknown }
  return d.decision === 'request_changes' && d.withdrawn !== true
}

/**
 * The last pass a scorer may judge of each role of a task at or before `at`. A conversation or a quota stop is
 * skipped, so it never takes what happened next away from the pass that did the work.
 */
export function lastPassesBefore(
  passes: readonly TaskPass[],
  taskId: number,
  at: Date,
): TaskPass[] {
  const last = new Map<string, TaskPass>()
  for (const pass of passes) {
    if (!eligible(pass) || pass.taskId !== taskId || pass.at > at) continue
    const seen = last.get(pass.role)
    if (
      !seen ||
      pass.at > seen.at ||
      (pass.at.getTime() === seen.at.getTime() && pass.runId > seen.runId)
    ) {
      last.set(pass.role, pass)
    }
  }
  return [...last.values()]
}

/**
 * The passes whose work was sent back: for each send-back that stands (`isSendBack`), the last pass a scorer may
 * judge of each role of its task before it. The attempt number says nothing of it: a send-back may start a run at
 * attempt 1, and a retry of the checks reaches attempt 2. A conversation recorded before the send-back is skipped,
 * so it never takes the signal away from the pass that was sent back.
 */
export function sentBackRuns(
  passes: readonly TaskPass[],
  intakes: readonly { taskId: number; at: Date; detail: unknown }[],
): Set<number> {
  const sent = new Set<number>()
  for (const back of intakes) {
    if (!isSendBack(back.detail)) continue
    for (const pass of lastPassesBefore(passes, back.taskId, back.at)) sent.add(pass.runId)
  }
  return sent
}

/** The review passes of each task a scorer may judge: a conversation with the reviewer is no round. */
export function reviewRoundsOf(passes: readonly TaskPass[]): Map<number, number> {
  const rounds = new Map<number, number>()
  for (const pass of passes) {
    if (pass.role !== 'reviewer' || !eligible(pass)) continue
    rounds.set(pass.taskId, (rounds.get(pass.taskId) ?? 0) + 1)
  }
  return rounds
}

/** Candidates with signals first, the most signals first, then the newest. */
export function candidateOrder<T extends { runId: number; signals: readonly string[] }>(
  candidates: readonly T[],
): T[] {
  return [...candidates].sort((a, b) => b.signals.length - a.signals.length || b.runId - a.runId)
}
