import { and, between, eq, gte, inArray, isNotNull, notLike, or, sql } from 'drizzle-orm'

import { LENS_PREFIX } from '../factory/lens-review'
import type { Database } from '../db'
import { REVIEW_WAIT_MS, shipmentOf } from '../../shared/business-board'
import {
  businessRequest,
  decision,
  evidence,
  metricPoint,
  metricSignal,
  requestReview,
  review,
  stageEvent,
  task,
  watch,
} from '../db/schema'

import { completeDays, evaluate, TAIL, type Baseline, type Broken, type Point } from './bands'
import { compareWeek, comparisonWindows, type WeekComparison } from './comparison'
import {
  BANDS,
  COMPARISON,
  isMetricName,
  METRIC_NAMES,
  METRICS,
  type BandConfig,
  type ComparisonConfig,
  type MetricName,
  type MetricSpec,
} from './config'
import {
  deliveriesOf,
  observe,
  personDecisions,
  type DecisionRow,
  type TaskHistory,
} from './history'
import { reviewObservations, type ReviewFact } from './business-review'
import { REPEAT_DAYS, repeatTouches } from './repeat-touch'
import { ALL_REPOSITORIES, dailySeries, type Series } from './series'

const DAY_MS = 86_400_000

export type MeasureDeps = {
  db: Database
  now?: () => Date
  config?: BandConfig
  metrics?: Record<MetricName, MetricSpec>
  /** Opens an issue in a repository and answers its URL. Without it an `act` signal is only recorded. */
  openIssue?: (repository: string, title: string, body: string) => Promise<string>
  /** The baseline date (`YYYY-MM-DD`, `FACTORY_BASELINE_FROM`). Without it no week is compared. */
  baselineFrom?: string
  comparison?: ComparisonConfig
}

/** One series' last week against the weeks before the baseline date. */
export type Comparison = { metric: MetricName; repository: string } & WeekComparison

export type Signal = { metric: MetricName; repository: string; day: string } & Broken

export type MeasureResult = {
  points: number
  /** The signals recorded on this pass. One already recorded for the same day and rule is not here. */
  signals: Signal[]
  issues: string[]
  /** Each series with a point in the week or the baseline, against the baseline; none without a date. */
  comparisons: Comparison[]
}

/** The first day the indicators cover: the band's window and the tail it reads, ending today. */
export function firstDay(now: Date, config: BandConfig): Date {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return new Date(today - (config.windowDays + TAIL) * DAY_MS)
}

/** The history of every task that did something since `since`, as the indicators read it. */
export async function loadHistories(db: Database, since: Date): Promise<TaskHistory[]> {
  const active = await db
    .selectDistinct({ id: stageEvent.taskId })
    .from(stageEvent)
    .where(gte(stageEvent.at, since))
  const ids = active.map((r) => r.id)
  if (ids.length === 0) return []
  const [tasks, events, reviews, checks, red] = await Promise.all([
    db
      .select({ id: task.id, repository: task.repository, createdAt: task.createdAt })
      .from(task)
      .where(inArray(task.id, ids)),
    db
      .select({
        taskId: stageEvent.taskId,
        stage: stageEvent.stage,
        at: stageEvent.at,
        detail: stageEvent.detail,
      })
      .from(stageEvent)
      .where(inArray(stageEvent.taskId, ids))
      .orderBy(stageEvent.id),
    db
      .select({ taskId: review.taskId, verdict: review.verdict, at: review.at })
      .from(review)
      .where(and(inArray(review.taskId, ids), notLike(review.reviewer, `${LENS_PREFIX}%`)))
      .orderBy(review.id),
    db
      .select({
        taskId: evidence.taskId,
        sha: evidence.sha,
        passed: evidence.passed,
        at: evidence.at,
      })
      .from(evidence)
      .where(inArray(evidence.taskId, ids)),
    db
      .selectDistinct({ taskId: watch.taskId })
      .from(watch)
      .where(and(inArray(watch.taskId, ids), eq(watch.status, 'red'))),
  ])
  const redIds = new Set(red.map((r) => r.taskId))
  return tasks.map((t) => ({
    repository: t.repository,
    createdAt: t.createdAt,
    events: events
      .filter((e) => e.taskId === t.id)
      .map((e) => ({
        stage: e.stage,
        at: e.at,
        detail: (e.detail ?? null) as Record<string, unknown> | null,
      })),
    reviews: reviews.filter((r) => r.taskId === t.id),
    evidence: checks.filter((c) => c.taskId === t.id),
    releaseWentRed: redIds.has(t.id),
  }))
}

/**
 * What the `requests_accepted` indicator reads (#1194): every task that went live since `since`, the same cards the
 * business board shows in "Live" to a PM, asked for on the board or not, with its first review. Read from the releases
 * since `REVIEW_WAIT_MS` before the window, not from the tasks active in it, so a request that went quiet once live is
 * still counted when its wait ends.
 */
export async function loadReviewFacts(db: Database, since: Date): Promise<ReviewFact[]> {
  const live = await db
    .select({
      taskId: stageEvent.taskId,
      repository: task.repository,
      at: stageEvent.at,
      detail: stageEvent.detail,
    })
    .from(stageEvent)
    .innerJoin(task, eq(task.id, stageEvent.taskId))
    .where(
      and(
        eq(stageEvent.stage, 'released'),
        // A request that went live before the window can still be reviewed, or left unreviewed, inside it.
        gte(stageEvent.at, new Date(since.getTime() - REVIEW_WAIT_MS)),
      ),
    )
    .orderBy(stageEvent.id)
  const firstLive = new Map<number, { repository: string; at: Date }>()
  for (const e of live) {
    if (firstLive.has(e.taskId)) continue
    if (shipmentOf(e.detail as Record<string, unknown> | null).shipped)
      firstLive.set(e.taskId, { repository: e.repository, at: e.at })
  }
  const ids = [...firstLive.keys()]
  if (ids.length === 0) return []
  // A review counts from when it became final: an acceptance at once, a request for changes once GitHub's issue for its
  // follow-up was recorded. Before that its claim may still be given back and take the review with it, so an
  // observation made of it could later vanish while the point it made stays. Taken in that order, a review that comes
  // later is always final later, so what a pass counted is never replaced.
  const reviews = await db
    .select({
      taskId: requestReview.taskId,
      outcome: requestReview.outcome,
      at: requestReview.at,
      openedAt: businessRequest.openedAt,
    })
    .from(requestReview)
    .leftJoin(businessRequest, eq(businessRequest.id, requestReview.followUpRequestId))
    .where(inArray(requestReview.taskId, ids))
  const first = new Map<number, NonNullable<ReviewFact['first']>>()
  for (const r of reviews) {
    const at = r.outcome === 'accepted' ? r.at : r.openedAt
    if (!at) continue
    const seen = first.get(r.taskId)
    if (!seen || at < seen.at) first.set(r.taskId, { outcome: r.outcome, at })
  }
  return ids.map((id) => ({
    repository: firstLive.get(id)!.repository,
    liveAt: firstLive.get(id)!.at,
    first: first.get(id) ?? null,
  }))
}

/** Every decision recorded since `since`, with the repository of its task. */
export async function loadDecisions(db: Database, since: Date): Promise<DecisionRow[]> {
  return db
    .select({
      repository: task.repository,
      kind: decision.kind,
      note: decision.note,
      at: decision.at,
    })
    .from(decision)
    .innerJoin(task, eq(task.id, decision.taskId))
    .where(gte(decision.at, since))
}

/**
 * Each series' week against its baseline, read from the saved points: the baseline weeks are usually older
 * than the window `measure` recomputes. Series of a metric no longer measured are left out.
 */
export async function compareWithBaseline(
  db: Database,
  now: Date,
  baselineFrom: string,
  metrics: Record<MetricName, MetricSpec> = METRICS,
  config: ComparisonConfig = COMPARISON,
): Promise<Comparison[]> {
  const { baseline, week } = comparisonWindows(now, baselineFrom, config)
  const rows = await db
    .select()
    .from(metricPoint)
    .where(
      or(
        between(metricPoint.day, baseline.from, baseline.to),
        between(metricPoint.day, week.from, week.to),
      ),
    )
    .orderBy(metricPoint.day)
  const groups = new Map<
    string,
    { metric: MetricName; repository: string; baseline: Point[]; week: Point[] }
  >()
  for (const row of rows) {
    if (!isMetricName(row.metric)) continue
    const key = JSON.stringify([row.metric, row.repository])
    const g = groups.get(key) ?? {
      metric: row.metric,
      repository: row.repository,
      baseline: [],
      week: [],
    }
    const p = { day: row.day, value: row.value, samples: row.samples }
    if (row.day <= baseline.to) g.baseline.push(p)
    if (row.day >= week.from) g.week.push(p)
    groups.set(key, g)
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        METRIC_NAMES.indexOf(a.metric) - METRIC_NAMES.indexOf(b.metric) ||
        a.repository.localeCompare(b.repository),
    )
    .map((g) => ({
      metric: g.metric,
      repository: g.repository,
      ...compareWeek(g.baseline, g.week, metrics[g.metric].worse, config),
    }))
}

async function savePoints(db: Database, series: Series[]): Promise<number> {
  const rows = series.flatMap((s) =>
    s.points.map((p) => ({
      metric: s.metric,
      repository: s.repository,
      day: p.day,
      value: p.value,
      samples: p.samples,
    })),
  )
  if (rows.length === 0) return 0
  await db
    .insert(metricPoint)
    .values(rows)
    .onConflictDoUpdate({
      target: [metricPoint.metric, metricPoint.repository, metricPoint.day],
      set: { value: sql`excluded.value`, samples: sql`excluded.samples`, updatedAt: sql`now()` },
    })
  return rows.length
}

const where = (repository: string) =>
  repository === ALL_REPOSITORIES ? 'all repositories' : repository

function format(value: number, unit: MetricSpec['unit']): string {
  if (unit === 'share') return `${(value * 100).toFixed(1)}%`
  if (unit === 'usd') return `US$ ${value.toFixed(2)}`
  return `${value.toFixed(1)} ${unit}`
}

/** The issue an `act` signal opens: what broke, against which baseline, and the points behind it. */
export function issueFor(
  s: Signal,
  spec: MetricSpec,
  baseline: Baseline,
  points: Point[],
  config: BandConfig,
): { title: string; body: string } {
  const latest = points[points.length - 1]
  const rows = points
    .slice(-(TAIL + 7))
    .map((p) => `| ${p.day} | ${format(p.value, spec.unit)} | ${p.samples} |`)
    .join('\n')
  return {
    title: `metrics: ${spec.label.toLowerCase()} left its control band in ${where(s.repository)} on ${s.day}`,
    body: [
      `**Area:** supervision / metrics`,
      '',
      `\`${s.metric}\` in ${where(s.repository)} broke \`${s.rule}\` on ${s.day}: ${format(latest.value, spec.unit)} from ${latest.samples} observations, against a baseline of ${format(baseline.mean, spec.unit)} ± ${format(baseline.sd, spec.unit)} over ${baseline.points} days (window of ${config.windowDays} days before the last ${TAIL}). The metric gets worse going ${spec.worse}.`,
      '',
      '| Day | Value | Observations |',
      '| --- | --- | --- |',
      rows,
      '',
      'Detection is deterministic (`src/server/metrics/bands.ts`, bands in `src/server/metrics/config.ts`). The `measure` cron opened this issue and opens no other for the same metric and repository within the window.',
    ].join('\n'),
  }
}

/**
 * Whether an issue already covers this signal: one for the same metric and repository within the window, or,
 * for the series of all repositories, one a repository opened for the same metric that day.
 */
async function alreadyFiled(db: Database, s: Signal, config: BandConfig): Promise<boolean> {
  const from = new Date(Date.parse(`${s.day}T00:00:00Z`) - config.windowDays * DAY_MS)
    .toISOString()
    .slice(0, 10)
  const sameSeries = and(eq(metricSignal.repository, s.repository), gte(metricSignal.day, from))
  const covered =
    s.repository === ALL_REPOSITORIES ? or(sameSeries, eq(metricSignal.day, s.day)) : sameSeries
  const [row] = await db
    .select({ id: metricSignal.id })
    .from(metricSignal)
    .where(and(eq(metricSignal.metric, s.metric), isNotNull(metricSignal.issueUrl), covered))
    .limit(1)
  return row !== undefined
}

async function act(
  deps: MeasureDeps,
  id: number,
  s: Signal,
  issue: { title: string; body: string },
  config: BandConfig,
): Promise<string | undefined> {
  if (!deps.openIssue || (await alreadyFiled(deps.db, s, config))) return undefined
  try {
    const url = await deps.openIssue(config.issueRepository, issue.title, issue.body)
    await deps.db.update(metricSignal).set({ issueUrl: url }).where(eq(metricSignal.id, id))
    return url
  } catch (error) {
    // Recorded, so the next pass tries again: the row has no issue yet.
    await deps.db
      .update(metricSignal)
      .set({ error: String(error) })
      .where(eq(metricSignal.id, id))
    console.error(
      JSON.stringify({ event: 'metric_issue_failed', metric: s.metric, error: String(error) }),
    )
    return undefined
  }
}

/** A signal recorded on an earlier pass whose issue could not be opened, so this pass tries again. */
async function failedEarlier(db: Database, sig: Signal) {
  const [row] = await db
    .select({ id: metricSignal.id })
    .from(metricSignal)
    .where(
      and(
        eq(metricSignal.metric, sig.metric),
        eq(metricSignal.repository, sig.repository),
        eq(metricSignal.day, sig.day),
        eq(metricSignal.rule, sig.rule),
        isNotNull(metricSignal.error),
      ),
    )
  return row
}

/** Records the rules a series breaks on its latest complete day, and opens an issue for each new `act`. */
async function signal(
  deps: MeasureDeps,
  s: Series,
  config: BandConfig,
  spec: MetricSpec,
  now: Date,
) {
  const out = { signals: [] as Signal[], issues: [] as string[] }
  // The bands read the last complete day: the current one is saved, and read once it has ended.
  const points = completeDays(s.points, now)
  const state = evaluate(points, spec.worse, config)
  if (state.kind !== 'evaluated') return out
  const latest = points[points.length - 1]
  for (const broken of state.broken) {
    const sig: Signal = { metric: s.metric, repository: s.repository, day: latest.day, ...broken }
    const [row] = await deps.db
      .insert(metricSignal)
      .values({ ...sig, value: latest.value, mean: state.baseline.mean, sd: state.baseline.sd })
      .onConflictDoNothing()
      .returning({ id: metricSignal.id })
    if (row) out.signals.push(sig)
    const pending = row ?? (await failedEarlier(deps.db, sig))
    if (!pending || broken.tier !== 'act') continue
    const issue = issueFor(sig, spec, state.baseline, points, config)
    const url = await act(deps, pending.id, sig, issue, config)
    if (url) out.issues.push(url)
  }
  return out
}

/**
 * One pass of the factory measuring itself: the indicators of every task active in the window, saved as daily
 * points, the control bands read on each series, and, given a baseline date, each series' last week against
 * the weeks before it. Detection involves no model.
 */
export async function measure(deps: MeasureDeps): Promise<MeasureResult> {
  const config = deps.config ?? BANDS
  const metrics = deps.metrics ?? METRICS
  const now = (deps.now ?? (() => new Date()))()
  const since = firstDay(now, config)
  const [histories, decisions, reviews] = await Promise.all([
    // The repeat touches look back past the window, so the histories start earlier than the points do.
    loadHistories(deps.db, new Date(since.getTime() - REPEAT_DAYS * DAY_MS)),
    loadDecisions(deps.db, since),
    loadReviewFacts(deps.db, since),
  ])
  const observations = [
    ...histories.flatMap(observe),
    ...repeatTouches(histories.flatMap(deliveriesOf)),
    ...personDecisions(decisions),
    ...reviewObservations(reviews, now),
  ].filter((o) => o.at >= since && o.at <= now)
  const series = dailySeries(observations, metrics)
  const points = await savePoints(deps.db, series)
  const result: MeasureResult = {
    points,
    signals: [],
    issues: [],
    comparisons: deps.baselineFrom
      ? await compareWithBaseline(deps.db, now, deps.baselineFrom, metrics, deps.comparison)
      : [],
  }
  // Each repository first, so the series of all of them knows whether a repository already filed the day.
  const ordered = [
    ...series.filter((s) => s.repository !== ALL_REPOSITORIES),
    ...series.filter((s) => s.repository === ALL_REPOSITORIES),
  ]
  for (const s of ordered) {
    const out = await signal(deps, s, config, metrics[s.metric], now)
    result.signals.push(...out.signals)
    result.issues.push(...out.issues)
  }
  return result
}

/**
 * What a pass logs: what it detected, when it detected anything, and the comparison with the baseline, when
 * there is one. A quiet pass logs nothing.
 */
export function measureLog(result: MeasureResult, baselineFrom: string | undefined): string[] {
  const { comparisons, ...detected } = result
  const lines: string[] = []
  if (detected.signals.length > 0 || detected.issues.length > 0) {
    lines.push(JSON.stringify({ event: 'measure', ...detected }))
  }
  if (comparisons.length > 0) {
    lines.push(JSON.stringify({ event: 'measure_comparison', baselineFrom, comparisons }))
  }
  return lines
}
