import { completeDays, type Point } from './bands'
import { compareWeek } from './comparison'
import {
  CONFIGURATION_WATCH,
  METRIC_NAMES,
  METRICS,
  type ConfigurationWatchConfig,
  type MetricName,
  type MetricSpec,
} from './config'
import type { Observation } from './history'
import { ALL_REPOSITORIES, dailySeries } from './series'

const DAY_MS = 86_400_000

/** An indicator that left its band after an integration, with what a person needs to judge it. */
export type Regression = {
  metric: MetricName
  label: string
  unit: MetricSpec['unit']
  /** The band of the mean after the integration, around the mean of the days before it. */
  low: number
  high: number
  baselineMean: number
  afterMean: number
  /** The days with a point, and the observations they were made of, on each side of the integration. */
  daysBefore: number
  daysAfter: number
  deliveriesBefore: number
  deliveriesAfter: number
}

/** Where a watch of an integration stands: still waiting for deliveries, over with nothing found, or regressed. */
export type WatchVerdict =
  | { kind: 'waiting' }
  | { kind: 'clear'; compared: number }
  | { kind: 'regressed'; regressions: Regression[] }

/** The factory-wide daily points of each indicator, made from `observations`. */
function pointsOf(
  observations: Observation[],
  metrics: Record<MetricName, MetricSpec>,
): Map<MetricName, Point[]> {
  return new Map(
    dailySeries(observations, metrics)
      .filter((s) => s.repository === ALL_REPOSITORIES)
      .map((s) => [s.metric, s.points]),
  )
}

const samples = (points: Point[]) => points.reduce((sum, p) => sum + p.samples, 0)

/** When a watch that started at `integratedAt` is over: its last day has ended too. */
export function watchEnds(integratedAt: Date, config: ConfigurationWatchConfig): Date {
  return new Date(integratedAt.getTime() + config.watchDays * DAY_MS)
}

/**
 * Reads each indicator of `metrics/config.ts` after an integration against the `baselineDays` before it (#1657).
 * The observations before the integration make the baseline, the ones after it, on complete days only and
 * inside the watch, make the mean that is compared; the integration's own day is split at its instant. An
 * indicator with fewer than `minAfterPoints` days after it is not compared yet. One whose mean is past the band
 * in the direction it gets worse is a regression; a better number never is. With no regression, the watch is
 * clear once it is over and waiting until then.
 */
export function configurationRegression(
  observations: Observation[],
  integratedAt: Date,
  now: Date,
  metrics: Record<MetricName, MetricSpec> = METRICS,
  config: ConfigurationWatchConfig = CONFIGURATION_WATCH,
): WatchVerdict {
  const from = integratedAt.getTime() - config.baselineDays * DAY_MS
  const until = Math.min(now.getTime(), watchEnds(integratedAt, config).getTime())
  const before = pointsOf(
    observations.filter((o) => o.at.getTime() >= from && o.at < integratedAt),
    metrics,
  )
  const after = pointsOf(
    observations.filter((o) => o.at > integratedAt && o.at.getTime() <= until),
    metrics,
  )
  const regressions: Regression[] = []
  let compared = 0
  for (const metric of METRIC_NAMES) {
    const spec = metrics[metric]
    const baseline = before.get(metric) ?? []
    const week = completeDays(after.get(metric) ?? [], now)
    if (week.length < config.minAfterPoints) continue
    const seen = compareWeek(baseline, week, spec.worse, {
      ...config,
      weekDays: config.watchDays,
    })
    if (seen.kind !== 'compared') continue
    compared += 1
    if (seen.verdict !== 'worse') continue
    regressions.push({
      metric,
      label: spec.label,
      unit: spec.unit,
      low: seen.low,
      high: seen.high,
      baselineMean: seen.baseline.mean,
      afterMean: seen.weekMean,
      daysBefore: baseline.length,
      daysAfter: week.length,
      deliveriesBefore: samples(baseline),
      deliveriesAfter: samples(week),
    })
  }
  if (regressions.length > 0) return { kind: 'regressed', regressions }
  return now >= watchEnds(integratedAt, config) ? { kind: 'clear', compared } : { kind: 'waiting' }
}
