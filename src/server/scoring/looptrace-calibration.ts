import type { LoopTraceStatus } from '../../shared/panel'
import type { CalibrationAsk, EvaluationAnswer } from '../trace/evaluators'
import { truthEvaluationOf } from '../trace/truth'

import { CALIBRATION_MIN_LABELS, type CalibrationStatus } from './calibration'
import { CANDIDATE_DAYS } from './calibration-store'
import { failed, labelOf, type ScoredRole, type Scorer } from './scorers'

/**
 * A judge's calibration in LoopTrace (#1670): its verdicts on the passes, sent as `eval.<evaluator>.label` under the
 * judge's own evaluator (`judgeEvaluatorName`, #1706), against
 * the scorer's own truth on each pass, sent as `eval.truth_<scorer>.label` (#1706): the outcome label the factory
 * recorded for that pass and scorer (#1659), the same one its own calibration reads, with no person labelling. The
 * task's fate (`eval.outcome.*`) is no judge's truth: a pass whose task was sent back may still have been efficient.
 * Pure: it reads and writes nothing; `looptrace-store.ts` asks LoopTrace and keeps the answer.
 */

/**
 * The lowest Cohen's kappa a judge may have and still file. Landis and Koch (1977, "The measurement of observer
 * agreement for categorical data", Biometrics 33) call 0.41 to 0.60 moderate agreement and anything lower fair or
 * slight: under 0.4 the judge agrees with what became of the work little more than chance would.
 */
export const KAPPA_MIN = 0.4

/**
 * The highest share of its verdicts a judge may abstain on and still file. LoopTrace leaves an abstention out of
 * the false pass rate, so a judge that abstains on the hard passes would look better than it is. This is a policy
 * of the factory, not a figure from the literature: abstentions may hide at most half of what the default false
 * pass limit (`DEFAULT_FALSE_PASS_MAX`, 0.2) allows.
 */
export const ABSTENTION_MAX = 0.1

/** The fewest pairs of a verdict and a truth a calibration needs: as many as a factory calibration needs labels. */
export const MIN_PAIRS = CALIBRATION_MIN_LABELS

/**
 * How often a scorer's calibration is asked for. LoopTrace stores every calibration it is asked for, and the
 * outcomes it is measured against settle over days, so once an hour is enough.
 */
export const ASK_EVERY_MS = 60 * 60_000

/** How far back the verdicts a calibration reads go: as far as the outcome labels of #1659. */
export const PERIOD_MS = CANDIDATE_DAYS * 86_400_000

/**
 * What a pass whose truth was written more than once pairs with: the newest, which is the label the factory holds
 * now. A label changes when the outcome does (a control band moves, a revert comes) and is withdrawn when the outcome
 * no longer says it, and each write is a newer span (`trace/truth.ts`); `worst` would keep a fail the factory has
 * since dropped, and LoopTrace's default, `single`, would leave every such pass out.
 */
export const TRUTH_RESOLUTION = 'latest' satisfies CalibrationAsk['truthResolution']

/** A scorer's judged labels, split into pass and fail. The one that says the judge could not tell is sent as `abstain`. */
export function judgeLabelsOf(scorer: Scorer): { pass: string[]; fail: string[] } {
  const judged = scorer.labels.filter((label) => label.judged)
  return {
    pass: judged.filter((label) => !failed(label)).map((label) => label.value),
    fail: judged.filter((label) => failed(label)).map((label) => label.value),
  }
}

/**
 * The period of a calibration: the last `PERIOD_MS`, the window the outcome labels cover. The evaluator holds only its
 * own judge's verdicts (#1706), so the whole window is that judge's, a backfill of older passes included.
 */
export function calibrationPeriod(now: Date) {
  return { from: new Date(now.getTime() - PERIOD_MS), to: now }
}

/**
 * The calibration the factory asks LoopTrace for: a scorer's verdicts against its own truth on each pass, read with
 * the scorer's own pass and fail. A scorer the outcome labels nothing for (`verbosity`, `rework`) has no truth span,
 * so LoopTrace pairs nothing and its answer is `insufficient`.
 */
export function calibrationAsk(scorer: Scorer, period: { from: Date; to: Date }): CalibrationAsk {
  return {
    from: period.from.toISOString(),
    to: period.to.toISOString(),
    groundTruth: { source: 'span_evaluation', name: truthEvaluationOf(scorer.key) },
    mapping: judgeLabelsOf(scorer),
    judgeLabels: judgeLabelsOf(scorer),
    truthResolution: TRUTH_RESOLUTION,
  }
}

export type LoopTraceAnswer = {
  outcome: 'answered' | 'refused' | 'unreached'
  reason: string
  /** The evaluator the request was for; null for one asked of the evaluator every judge of the scorer shared. */
  evaluatorName: string | null
  /** What LoopTrace says it calibrated: null for the rule evaluator the factory keeps. */
  judgeModelSeen: string | null
  promptHashSeen: string | null
  n: number | null
  abstained: number | null
  agreement: number | null
  kappa: number | null
  falsePassRate: number | null
  abstentionRate: number | null
}

/**
 * Where a judge stands in LoopTrace, given the evaluator that holds its verdicts now: `other_judge` for a request
 * about any other evaluator (another judge's, or the one every judge of the scorer shared), answered or not, or when
 * LoopTrace says it calibrated a model or a prompt the factory never sent; `unreached` when it gave no answer,
 * `refused` for one the factory does not trust, `insufficient`
 * with fewer than `MIN_PAIRS` pairs or no bad work to tell a false pass by, `abstains` past `ABSTENTION_MAX`,
 * `above_threshold` past the owner's false pass limit, `low_agreement` under `KAPPA_MIN`, `calibrated` otherwise.
 * A native evaluator (`options.native`, #1744) is LoopTrace's own model judge, which it may name.
 */
export function loopTraceStatus(
  answer: LoopTraceAnswer,
  falsePassMax: number,
  evaluatorName: string,
  options: { native?: boolean } = {},
): LoopTraceStatus {
  if (answer.evaluatorName !== evaluatorName) return 'other_judge'
  if (answer.outcome !== 'answered') return answer.outcome
  // A native evaluator (#1744) calls a model itself, so LoopTrace names one; only the exported rule must name none.
  if (!options.native && (answer.judgeModelSeen !== null || answer.promptHashSeen !== null)) {
    return 'other_judge'
  }
  if (answer.n === null || answer.n < MIN_PAIRS) return 'insufficient'
  if (answer.falsePassRate === null || answer.kappa === null) return 'insufficient'
  if (answer.abstentionRate !== null && answer.abstentionRate > ABSTENTION_MAX) return 'abstains'
  if (answer.falsePassRate > falsePassMax) return 'above_threshold'
  if (answer.kappa < KAPPA_MIN) return 'low_agreement'
  return 'calibrated'
}

/**
 * Whether a scorer's failures may file. LoopTrace never loosens the factory's own calibration: when it answered,
 * both must be calibrated. When it was not reached for the judge as it is now, or not asked (tracing is off), the
 * factory's calibration decides alone.
 */
export function trustedWith(
  factory: CalibrationStatus,
  looptrace: LoopTraceStatus | undefined,
  options: { loopTraceAlone?: boolean } = {},
): boolean {
  // A scorer LoopTrace judged and answered for on `LOOPTRACE_ALONE_DAYS` days in a row (#1746) needs only LoopTrace's.
  if (options.loopTraceAlone) return looptrace === 'calibrated'
  if (factory !== 'calibrated') return false
  return looptrace === undefined || looptrace === 'unreached' || looptrace === 'calibrated'
}

/**
 * How many UTC days in a row LoopTrace must have answered for a scorer it judges before the factory's own
 * calibration stops being required (#1746). Until then both calibrations must pass.
 */
export const LOOPTRACE_ALONE_DAYS = 14

const DAY_MS = 86_400_000
const utcDay = (at: Date) => Math.floor(at.getTime() / DAY_MS)

/**
 * The UTC days in a row, ending on the day of `now`, on which LoopTrace answered (`answeredAt`, the times of the
 * `answered` requests of one evaluator), at most `LOOPTRACE_ALONE_DAYS`. A day with no answer ends the run.
 */
export function answeredStreak(answeredAt: readonly Date[], now: Date): number {
  const days = new Set(answeredAt.map(utcDay))
  const today = utcDay(now)
  let streak = 0
  while (streak < LOOPTRACE_ALONE_DAYS && days.has(today - streak)) streak++
  return streak
}

/** Whether LoopTrace answered on each of the last `LOOPTRACE_ALONE_DAYS` UTC days, today included. */
export const loopTraceAlone = (answeredAt: readonly Date[], now: Date): boolean =>
  answeredStreak(answeredAt, now) >= LOOPTRACE_ALONE_DAYS

/**
 * Whether a scorer's passes are handed to its native evaluator (#1745): the newest request about that evaluator, for
 * the judge as it is now, was answered and is `calibrated` under the same limits as any judge. An answer LoopTrace
 * could not give, or one past any limit, keeps the factory's own judge.
 */
export const handedToLoopTrace = (
  newest: LoopTraceAnswer | undefined,
  falsePassMax: number,
  nativeName: string,
): boolean =>
  newest !== undefined &&
  loopTraceStatus(newest, falsePassMax, nativeName, { native: true }) === 'calibrated'

/**
 * Whether LoopTrace judges a scorer instead of the factory (#1745, #1746): a scorer that may file and judges at
 * all, whose native evaluator's newest request passes (`handedToLoopTrace`). The cron and the Self-improvement page
 * both read it, so the page says where each scorer is judged as the cron does.
 */
export const judgedByLoopTrace = (
  scorer: Scorer,
  newest: LoopTraceAnswer | undefined,
  falsePassMax: number,
  nativeName: string,
  rate: number,
): boolean =>
  scorer.calibrated !== false && rate > 0 && handedToLoopTrace(newest, falsePassMax, nativeName)

/** A pass a native verdict may land on: one the hourly sample could judge, with its task. */
export type NativeCandidate = { runId: number; taskId: number; role: ScoredRole }

/**
 * A `fail` evaluation of a native evaluator as the `scorer_verdict` the factory keeps (#1745), or undefined when it
 * is no failure of this scorer or its trace is no pass of a role the scorer judges. It keeps LoopTrace's model and
 * prompt hash, so it is told apart from a verdict of the factory's judge.
 */
export function nativeVerdictOf(
  scorer: Scorer,
  evaluation: EvaluationAnswer,
  pass: NativeCandidate | undefined,
  evaluatorName: string,
) {
  if (!pass || !scorer.roles.includes(pass.role)) return undefined
  const label = evaluation.label === null ? undefined : labelOf(scorer, evaluation.label)
  if (!label || !failed(label)) return undefined
  return {
    runId: pass.runId,
    taskId: pass.taskId,
    scorer: scorer.key,
    role: pass.role,
    outcome: 'judged' as const,
    label: label.value,
    score: label.score,
    judged: true,
    failed: true,
    reason: evaluation.explanation?.trim() || `failed by the LoopTrace evaluator ${evaluatorName}`,
    cause: null,
    judgeModel: evaluation.judgeModel ?? evaluatorName,
    fingerprint: evaluation.promptHash,
    passProbability: null,
    confidence: null,
    costUsd: evaluation.costUsd,
  }
}
