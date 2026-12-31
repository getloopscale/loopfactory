import { BANDS } from '../metrics/config'
import { statsOf } from '../metrics/bands'

import { isSendBack, lastPassesBefore, outOfTime, type TaskPass } from './calibration'
import { reworkSeen, type TaskHistory } from './evidence'
import { FINISHED_STAGES } from './facts'
import {
  cannotTellOf,
  labelOf,
  scorerOf,
  type Scorer,
  type ScorerKey,
  type ScorerLabel,
} from './scorers'

/**
 * Outcome labels (#1659): what happened to a pass after it settled, read from facts the factory already records,
 * says whether a scorer should have passed or failed it. A calibration run measures a judge against them as it does
 * against a person's label, so a judge's failures may file an issue with nobody labelling. Pure: it reads and
 * writes nothing. A pass whose outcome is not settled, or mixed, gets no label, as a judge that could not tell.
 */

/**
 * The scorers an outcome labels. `rework` is not here: no model judges it, its verdict is read from the task's
 * history itself (`reworkLabel`, #1947), so there is no judge to calibrate.
 */
export const OUTCOME_SCORERS = [
  'task_compliance',
  'efficiency',
] as const satisfies readonly ScorerKey[]

/** How many deviations above its role's mean a pass's cost or steps are past the upper control band. */
export const BAND_SIGMAS = 3

/** A pass as the outcome reads it. */
export type OutcomePass = TaskPass & {
  ok: boolean
  costUsd: number | null
  /** The steps the pass stored, which stand for its turns; null when it stored none. */
  steps: number | null
}

/** A task as the outcome reads it. */
export type OutcomeTask = {
  id: number
  stage: string
  /** The verdict of its first review round, if it had one. */
  firstReview: 'approve' | 'changes' | 'invalid' | undefined
  /** A revert of its merge was opened (`watch.revert_url`). */
  reverted: boolean
  /**
   * A release check reproduced a finding on the release that shipped its merge: `alone` when the task was the only
   * one that release shipped, `shared` when other tasks were in it too, so the finding is no one task's.
   */
  releaseFinding: 'alone' | 'shared' | undefined
}

export type OutcomeEvent = { taskId: number; stage: string; at: Date; detail: unknown }

export type OutcomeLabel = { runId: number; scorer: ScorerKey; label: string }

/**
 * A send-back for missing acceptance: one that stands (`isSendBack`), and not an automatic run that only merged the
 * base, which says nothing of the work.
 */
export function sentBackForAcceptance(detail: unknown): boolean {
  if (!isSendBack(detail)) return false
  return (detail as { mergeBase?: unknown }).mergeBase !== true
}

/** The highest judged label of a scorer, for a pass, and its lowest, for a failure. */
export function outcomeValues(scorer: Scorer): { pass: string; fail: string } {
  const judged = scorer.labels.filter((label) => label.judged)
  const byScore = [...judged].sort((a, b) => b.score - a.score)
  return { pass: byScore[0]!.value, fail: byScore[byScore.length - 1]!.value }
}

/** The label a scorer computed from history records, with why; no judge is asked. */
export type HistoryVerdict = { label: ScorerLabel; reason: string }

/**
 * The verdict of a scorer computed from a finished task's history (#1947), with no model: a send-back that stood
 * (`isSendBack`) fails, with the scorer's lowest judged label; a history with an approved first round and no
 * rework, send-back or retry (`reworkSeen` false) passes with its highest; any other history, a retry of the
 * environment among them, is the label that could not tell.
 */
export function reworkLabel(scorer: Scorer, history: TaskHistory): HistoryVerdict | undefined {
  const values = outcomeValues(scorer)
  const sentBack = history.stages.some(
    (event) => event.stage === 'intake' && isSendBack(event.detail),
  )
  const pick = (value: string | undefined, reason: string) => {
    const label = value === undefined ? undefined : labelOf(scorer, value)
    return label ? { label, reason } : undefined
  }
  if (sentBack) {
    return pick(
      values.fail,
      'a send-back of the work stood: computed from the history, no judge was asked',
    )
  }
  if (!reworkSeen(history)) {
    return pick(
      values.pass,
      'approved in its first review round with no rework: computed from the history, no judge was asked',
    )
  }
  return pick(
    cannotTellOf(scorer)?.value,
    'the history shows rework but no send-back that stood: computed from the history, it cannot tell',
  )
}

/** The mean of a series and its upper control band. */
export type SeriesBand = { mean: number; upper: number }

/**
 * The mean and the upper control band of a series: `BAND_SIGMAS` deviations over its mean, over at least
 * `BANDS.minBaselinePoints` values. Undefined with too few values; values all equal have the band at their value.
 */
export function seriesBand(values: readonly number[]): SeriesBand | undefined {
  if (values.length < BANDS.minBaselinePoints) return undefined
  const stats = statsOf([...values], BANDS.minBaselinePoints)
  if (!stats) return { mean: values[0]!, upper: values[0]! }
  return { mean: stats.mean, upper: stats.mean + BAND_SIGMAS * stats.sd }
}

/** The upper control band of a series (`seriesBand`), undefined with too few values. */
export function upperBand(values: readonly number[]): number | undefined {
  return seriesBand(values)?.upper
}

/** Later than any pass: every pass of a task is before it. */
const END_OF_TIME = new Date(8.64e15)

const eligible = (pass: TaskPass) => !pass.conversation && !pass.quota

/** The band a role's passes are held to over a period, for cost and for steps (#1812). */
export type RoleBand = { cost: SeriesBand | undefined; steps: SeriesBand | undefined }

/** The band of one role over the passes of the period; a conversation or a quota stop is not counted. */
export function roleBand(passes: readonly OutcomePass[], role: string): RoleBand {
  const own = passes.filter((p) => eligible(p) && p.role === role)
  return {
    cost: seriesBand(own.flatMap((p) => (p.costUsd === null ? [] : [p.costUsd]))),
    steps: seriesBand(own.flatMap((p) => (p.steps === null ? [] : [p.steps]))),
  }
}

/** The upper bands of each role over the passes of the period, for cost and for steps. */
export function bandsOf(
  passes: readonly OutcomePass[],
): Map<string, { cost: number | undefined; steps: number | undefined }> {
  const roles = new Set(passes.filter(eligible).map((p) => p.role))
  const out = new Map<string, { cost: number | undefined; steps: number | undefined }>()
  for (const role of roles) {
    const band = roleBand(passes, role)
    out.set(role, { cost: band.cost?.upper, steps: band.steps?.upper })
  }
  return out
}

/**
 * The passes that ran out of time: for each `failed` event whose error says so (`outOfTime`), the last pass of each
 * role of its task before it.
 */
export function timedOutRuns(
  passes: readonly TaskPass[],
  events: readonly OutcomeEvent[],
): Set<number> {
  const out = new Set<number>()
  for (const event of events) {
    const error = ((event.detail ?? {}) as { error?: unknown }).error
    if (event.stage === 'failed' && typeof error === 'string' && outOfTime(error)) {
      for (const pass of lastPassesBefore(passes, event.taskId, event.at)) out.add(pass.runId)
    }
  }
  return out
}

/**
 * The outcome labels of the passes in `label`, read from every pass of their tasks (`passes`), the tasks, and their
 * `intake` and `failed` events. `bandPasses` are the passes of the period each role's control band is made of.
 *
 * `task_compliance` (builder): fails the last builder pass before a send-back for missing acceptance, and the last
 * builder pass of a task whose merge was reverted or whose release alone a release check found broken; passes every
 * builder pass of a task released with an approval in its first review round and no such send-back. A finding on a
 * release several tasks shipped is mixed: those tasks' builder passes get nothing.
 *
 * `efficiency` (its roles): fails a pass that ran out of time, as the last pass of its role before the failure, or
 * whose cost or steps are above its role's upper band; passes one that ended well inside both bands of a task that
 * finished. A pass with no band, no cost or no steps, or of a task that has not finished, gets nothing.
 */
export function outcomeLabels(input: {
  label: readonly OutcomePass[]
  passes: readonly TaskPass[]
  bandPasses: readonly OutcomePass[]
  tasks: ReadonlyMap<number, OutcomeTask>
  events: readonly OutcomeEvent[]
}): OutcomeLabel[] {
  const compliance = scorerOf('task_compliance')!
  const efficiency = scorerOf('efficiency')!
  const complianceValues = outcomeValues(compliance)
  const efficiencyValues = outcomeValues(efficiency)

  const sentBack = new Set<number>()
  const sentBackTasks = new Set<number>()
  for (const event of input.events) {
    if (event.stage === 'intake' && sentBackForAcceptance(event.detail)) {
      sentBackTasks.add(event.taskId)
      for (const pass of lastPassesBefore(input.passes, event.taskId, event.at)) {
        sentBack.add(pass.runId)
      }
    }
  }
  const timedOut = timedOutRuns(input.passes, input.events)
  // The task's last builder pass, which a revert or a release finding blames.
  const lastBuilder = new Map<number, TaskPass>()
  for (const task of input.tasks.values()) {
    const last = lastPassesBefore(input.passes, task.id, END_OF_TIME).find(
      (p) => p.role === 'builder',
    )
    if (last) lastBuilder.set(task.id, last)
  }
  const bands = bandsOf(input.bandPasses)

  const out: OutcomeLabel[] = []
  for (const pass of input.label) {
    if (!eligible(pass)) continue
    const task = input.tasks.get(pass.taskId)
    if (!task) continue

    if ((compliance.roles as readonly string[]).includes(pass.role)) {
      const blamed =
        (task.reverted || task.releaseFinding === 'alone') &&
        lastBuilder.get(task.id)?.runId === pass.runId
      const fails = sentBack.has(pass.runId) || blamed
      const passes =
        task.stage === 'released' &&
        task.firstReview === 'approve' &&
        !sentBackTasks.has(task.id) &&
        !task.reverted &&
        task.releaseFinding === undefined
      if (fails) {
        out.push({ runId: pass.runId, scorer: 'task_compliance', label: complianceValues.fail })
      } else if (passes) {
        out.push({ runId: pass.runId, scorer: 'task_compliance', label: complianceValues.pass })
      }
    }

    if ((efficiency.roles as readonly string[]).includes(pass.role)) {
      const band = bands.get(pass.role)
      const over =
        (pass.costUsd !== null && band?.cost !== undefined && pass.costUsd > band.cost) ||
        (pass.steps !== null && band?.steps !== undefined && pass.steps > band.steps)
      const inside =
        pass.costUsd !== null &&
        pass.steps !== null &&
        band?.cost !== undefined &&
        band.steps !== undefined &&
        pass.costUsd <= band.cost &&
        pass.steps <= band.steps
      if (timedOut.has(pass.runId) || over) {
        out.push({ runId: pass.runId, scorer: 'efficiency', label: efficiencyValues.fail })
      } else if (inside && pass.ok && FINISHED_STAGES.includes(task.stage as never)) {
        out.push({ runId: pass.runId, scorer: 'efficiency', label: efficiencyValues.pass })
      }
    }
  }
  return out
}
