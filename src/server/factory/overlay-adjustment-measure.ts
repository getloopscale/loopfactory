import type { AdjustmentIndicator, AdjustmentMeasure, MeasureSide } from '../../shared/overlay'

/**
 * An applied adjustment is measured on its repository (#1730): the tasks created in the window after it was applied
 * against those created in the same span before it, on four indicators. Once the window ends it is kept, or undone
 * when an indicator got worse; with too few finished tasks on a side it stays applied and says why. Pure: it reads
 * and writes nothing.
 */

/** What the measure reads of one task of the repository. */
export type TaskFacts = {
  createdAt: Date
  /** It reached an end: delivered, released, handed over or failed. A cancelled or running task is not counted. */
  finished: boolean
  /** It has a `released` event. */
  released: boolean
  /** A person made a decision on it (`byPerson` of `metrics/history.ts`). */
  personDecided: boolean
  /** A send-back that stands (`isSendBack`). */
  sentBack: boolean
  /** A check of it failed. */
  checksRed: boolean
  /** The cost of its agent runs, or undefined when none recorded one. */
  costUsd: number | undefined
}

export type MeasureConfig = {
  /** The days after the application whose tasks are compared, and the days before it they are compared with. */
  windowDays: number
  /** The finished tasks each side needs to be compared. */
  minTasks: number
  /** How far a share moves in the direction it gets worse before it counts as worse. */
  shareWorsening: number
  /** The ratio of the cost per task after to before from which it counts as worse. */
  costWorsening: number
}

export const ADJUSTMENT_MEASURE: MeasureConfig = {
  windowDays: 7,
  minTasks: 5,
  shareWorsening: 0.15,
  costWorsening: 1.25,
}

const DAY_MS = 86_400_000

const LABELS: Record<AdjustmentIndicator, string> = {
  released_without_person: 'released without a person',
  sent_back: 'sent back',
  checks_red: 'checks red',
  cost_per_task: 'cost per task',
}

/** When the window of an adjustment applied at `appliedAt` ends. */
export function windowEnds(appliedAt: Date, config: MeasureConfig = ADJUSTMENT_MEASURE): Date {
  return new Date(appliedAt.getTime() + config.windowDays * DAY_MS)
}

/** Each indicator over the finished tasks of one side. */
export function sideOf(tasks: readonly TaskFacts[]): MeasureSide {
  const done = tasks.filter((t) => t.finished)
  const n = done.length
  const share = (pick: (t: TaskFacts) => boolean) =>
    n === 0 ? undefined : done.filter(pick).length / n
  const costs = done.map((t) => t.costUsd).filter((c): c is number => c !== undefined)
  const values: MeasureSide['values'] = {
    released_without_person: share((t) => t.released && !t.personDecided),
    sent_back: share((t) => t.sentBack),
    checks_red: share((t) => t.checksRed),
    cost_per_task: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : undefined,
  }
  for (const key of Object.keys(values) as AdjustmentIndicator[])
    if (values[key] === undefined) delete values[key]
  return { tasks: n, values }
}

/** Whether an indicator got worse from `before` to `after`. A better number never is. */
function gotWorse(
  indicator: AdjustmentIndicator,
  before: number,
  after: number,
  config: MeasureConfig,
): boolean {
  switch (indicator) {
    case 'released_without_person':
      return before - after >= config.shareWorsening
    case 'sent_back':
    case 'checks_red':
      return after - before >= config.shareWorsening
    case 'cost_per_task':
      return before > 0 ? after >= before * config.costWorsening : false
  }
}

function shown(indicator: AdjustmentIndicator, value: number): string {
  return indicator === 'cost_per_task' ? `$${value.toFixed(2)}` : `${Math.round(value * 100)}%`
}

export type MeasureDecision =
  | { kind: 'waiting' }
  | { kind: 'undecided'; reason: string; measure: AdjustmentMeasure }
  | { kind: 'kept'; reason: string; measure: AdjustmentMeasure }
  | { kind: 'undone'; reason: string; measure: AdjustmentMeasure }

/**
 * What becomes of an applied adjustment at `now`: nothing while its window is open; then undone when an indicator
 * got worse, with the reason naming it, kept when none did, or left applied with the reason when a side had fewer than
 * `minTasks` finished tasks. The tasks are the repository's, created in the window before or after `appliedAt`.
 */
export function decideMeasure(
  tasks: readonly TaskFacts[],
  appliedAt: Date,
  now: Date,
  config: MeasureConfig = ADJUSTMENT_MEASURE,
): MeasureDecision {
  const ends = windowEnds(appliedAt, config)
  if (now < ends) return { kind: 'waiting' }
  const from = appliedAt.getTime() - config.windowDays * DAY_MS
  const before = sideOf(
    tasks.filter((t) => t.createdAt.getTime() >= from && t.createdAt < appliedAt),
  )
  const after = sideOf(tasks.filter((t) => t.createdAt >= appliedAt && t.createdAt < ends))
  const short = [
    before.tasks < config.minTasks ? `${before.tasks} finished before it` : undefined,
    after.tasks < config.minTasks ? `${after.tasks} finished after it` : undefined,
  ].filter(Boolean)
  if (short.length > 0)
    return {
      kind: 'undecided',
      reason: `Not decided: too few tasks to compare (${short.join(', ')}; each side needs ${config.minTasks}).`,
      measure: { before, after, worse: [] },
    }
  const worse = (Object.keys(LABELS) as AdjustmentIndicator[]).filter((indicator) => {
    const b = before.values[indicator]
    const a = after.values[indicator]
    return b !== undefined && a !== undefined && gotWorse(indicator, b, a, config)
  })
  const measure: AdjustmentMeasure = { before, after, worse }
  if (worse.length > 0) {
    const named = worse.map(
      (i) =>
        `${LABELS[i]} went from ${shown(i, before.values[i]!)} to ${shown(i, after.values[i]!)}`,
    )
    return {
      kind: 'undone',
      reason: `Undone: ${named.join('; ')} (${before.tasks} tasks before, ${after.tasks} after).`,
      measure,
    }
  }
  return {
    kind: 'kept',
    reason: `Kept: no indicator got worse (${before.tasks} tasks before, ${after.tasks} after).`,
    measure,
  }
}
