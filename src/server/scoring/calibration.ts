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
  exactRate: number | null
  passFailRate: number | null
  /** `falsePasses / humanFailed`; null when the person failed nothing. */
  falsePassRate: number | null
}

const share = (part: number, whole: number) => (whole === 0 ? null : part / whole)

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
    exactRate: share(exact, entries.length),
    passFailRate: share(passFail, entries.length),
    falsePassRate: share(falsePasses, humanFailed),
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
  // Every entry needs a judged label of the scorer: an error, an entry not asked yet or an abstention leaves a
  // pass a person labelled without a judgement, so it can only hide a false pass.
  if (agreement.entries === 0 || agreement.usable < agreement.entries) return 'insufficient'
  if (agreement.falsePassRate === null) return 'insufficient'
  return agreement.falsePassRate > falsePassMax ? 'above_threshold' : 'calibrated'
}

/** Only a calibrated judge's failures are trusted to file an issue. */
export const trusted = (status: CalibrationStatus) => status === 'calibrated'

/**
 * Whether a scorer needs a new run on its own: it has a labelled set, its last run was for another model or other
 * instructions, and no run for the current ones is waiting.
 */
export function rerunDue(input: {
  labels: number
  latest: { judgeModel: string; fingerprint: string } | undefined
  current: { judgeModel: string; fingerprint: string }
}): boolean {
  const { labels, latest, current } = input
  if (labels === 0 || !latest) return false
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
  const judged = passes.filter(eligible)
  for (const back of intakes) {
    if (!isSendBack(back.detail)) continue
    const last = new Map<string, TaskPass>()
    for (const pass of judged) {
      if (pass.taskId !== back.taskId || pass.at > back.at) continue
      const seen = last.get(pass.role)
      if (
        !seen ||
        pass.at > seen.at ||
        (pass.at.getTime() === seen.at.getTime() && pass.runId > seen.runId)
      ) {
        last.set(pass.role, pass)
      }
    }
    for (const pass of last.values()) sent.add(pass.runId)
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
