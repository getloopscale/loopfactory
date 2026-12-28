import { completeDays, type Point } from './bands'
import { breachCount } from './binomial'
import { compareWeek } from './comparison'
import {
  CONFIGURATION_WATCH,
  METRIC_NAMES,
  METRICS,
  OUTCOME_MONITOR,
  type ConfigurationWatchConfig,
  type MetricName,
  type MetricSpec,
  type OutcomeMonitorConfig,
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

/** What a breach of a watch's LoopTrace monitor is decided over (#1669). */
export type MonitorBreachFacts = {
  watch: { status: 'watching' | 'reverting' | 'reverted' | 'clear'; integratedAt: Date }
  /** When LoopTrace sent the breach (`webhook-timestamp`), already checked against the clock. */
  sentAt: Date
  /** The window the factory created the monitor with, and the count of bad passes in it that breaches. */
  windowSize: number
  breachCount: number
  /** The breaching traces the breach names that are passes recorded after the integration. */
  breachingAfter: number
}

export type MonitorBreachDecision =
  | { kind: 'revert'; share: number }
  | { kind: 'ignore'; reason: 'watch_closed' | 'outside_window' | 'before_integration' }

/**
 * Whether a breach of a watch's monitor reverts its integration. LoopTrace's window holds the last passes of every
 * kind, and right after an integration most of them ran before it, so the breach counts only when the breaching
 * passes recorded after the integration reach the breach count of the whole window on their own. A watch that is no
 * longer watching, or a breach sent outside its days, reverts nothing.
 */
export function decideMonitorBreach(
  facts: MonitorBreachFacts,
  config: ConfigurationWatchConfig = CONFIGURATION_WATCH,
): MonitorBreachDecision {
  if (facts.watch.status !== 'watching') return { kind: 'ignore', reason: 'watch_closed' }
  if (
    facts.sentAt < facts.watch.integratedAt ||
    facts.sentAt >= watchEnds(facts.watch.integratedAt, config)
  ) {
    return { kind: 'ignore', reason: 'outside_window' }
  }
  if (facts.breachingAfter < facts.breachCount)
    return { kind: 'ignore', reason: 'before_integration' }
  return { kind: 'revert', share: facts.breachingAfter / facts.windowSize }
}

/** The threshold of a watch's monitor, with what it was set from (#1669). */
export type OutcomeMonitorThreshold = {
  windowSize: number
  /** k: the count of bad passes among the last `windowSize` that breaches. */
  breachCount: number
  /** p0: the bad rate the window is compared with. */
  baselineRate: number
  /** The outcomes p0 was read from; fewer than `minOutcomes` means p0 is `fallbackRate`. */
  baselineOutcomes: number
}

/**
 * The threshold of a watch's monitor from the outcomes of the days before its integration: p0 their bad rate, or
 * `fallbackRate` when there are fewer than `minOutcomes`, and k the smallest count a window at p0 reaches with a
 * chance of at most `alpha`.
 */
export function outcomeMonitorThreshold(
  before: { bad: number; total: number },
  config: OutcomeMonitorConfig = OUTCOME_MONITOR,
): OutcomeMonitorThreshold {
  const baselineRate =
    before.total >= config.minOutcomes ? before.bad / before.total : config.fallbackRate
  return {
    windowSize: config.windowSize,
    breachCount: breachCount(config.windowSize, baselineRate, config.alpha),
    baselineRate,
    baselineOutcomes: before.total,
  }
}
