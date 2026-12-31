import { and, asc, eq, gte, inArray } from 'drizzle-orm'

import type { Database } from '../db'
import { configurationWatch, stageEvent, task } from '../db/schema'
import { heldForEvaluation } from '../evals/cases'
import type { GithubApp } from '../github/app'
import type { IssuesApi } from '../github/issues-api'
import type { GithubApi } from '../github/pulls'
import {
  configurationRegression,
  type Regression,
  type WatchVerdict,
} from '../metrics/config-watch'
import {
  CONFIGURATION_WATCH,
  METRICS,
  type ConfigurationWatchConfig,
  type MetricName,
  type MetricSpec,
} from '../metrics/config'
import type { Observation } from '../metrics/history'
import { format, loadObservations } from '../metrics/measure'
import { readFacts } from './change-size'
import { errorMessage } from './error-message'
import { issueRef } from './item-ref'

/**
 * The factory watches its own indicators after it integrated held agent configuration by itself (#1657). An
 * indicator that leaves its band against the days before the integration opens one pull request that reverts it,
 * labels the issue and comments there. Nothing in here calls a merge: the revert goes through the normal review.
 */

const DAY_MS = 86_400_000

/** The label a regressed integration's issue gets. */
export const CONFIG_REGRESSION_LABEL = {
  name: 'config-regression',
  color: 'b60205',
  description: 'A change to the agents the factory integrated made its indicators worse',
}

/** What a pass asks of GitHub: a token, a revert, a comment and a label. No merge of any kind. */
export type ConfigWatchGithub = {
  github: GithubApp
  api: Pick<GithubApi, 'revertPullRequest' | 'commentOnIssue'>
  issues: Pick<IssuesApi, 'ensureLabel' | 'addLabels'>
}

export type ConfigWatchDeps = ConfigWatchGithub & {
  db: Database
  now?: () => Date
  /** The factory's repository, another name for a fork (`heldForEvaluation`). */
  ownRepository?: string
  metrics?: Record<MetricName, MetricSpec>
  config?: ConfigurationWatchConfig
}

/** A watch that is still open, with what its revert and comment need. */
export type OpenConfigurationWatch = {
  id: number
  repository: string
  issueNumber: number
  issueTitle: string
  sha: string
  pullRequestNumber: number
  integratedAt: Date
}

/** How a watch's row changes. `claim` takes a watching watch for its revert, and only once. */
export type ConfigWatchStore = {
  claim(id: number, indicator: string, detail: string): Promise<boolean>
  finish(
    id: number,
    from: 'watching' | 'reverting',
    fields: { status: 'reverted' | 'clear'; revertUrl?: string | null; detail: string },
  ): Promise<boolean>
}

export type ConfigWatchResult = {
  started: number[]
  reverted: number[]
  clear: number[]
  waiting: number
  /** The watches this pass could not settle, each with what went wrong. The others went on. */
  errors: { id: number; repository: string; error: string }[]
}

/** The line the measure cron logs for a pass, or null when nothing started, ended or failed. */
export function configWatchLog(result: ConfigWatchResult): string | null {
  const moved = result.started.length + result.reverted.length + result.clear.length
  if (moved === 0 && result.errors.length === 0) return null
  return JSON.stringify({ event: 'configuration_watch', ...result })
}

/** One indicator as a person reads it: where it is now, its band, and the deliveries on each side. */
function line(r: Regression): string {
  return (
    `- \`${r.metric}\` (${r.label}): ${format(r.afterMean, r.unit)} after the integration, over ` +
    `${r.deliveriesAfter} deliveries on ${r.daysAfter} days, outside its band of ${format(r.low, r.unit)} ` +
    `to ${format(r.high, r.unit)} around ${format(r.baselineMean, r.unit)}, from ${r.deliveriesBefore} ` +
    `deliveries on ${r.daysBefore} days before it.`
  )
}

/**
 * What made a watch open its revert, as the revert and the issue say it: the factory's own indicators that left
 * their band, or a LoopTrace monitor over the outcome of its passes that breached (#1669).
 */
export type RevertSignal = {
  /** What the watch row records as its indicator. */
  indicator: string
  /** The end of the revert's title. */
  headline: string
  /** What happened since the integration, as the end of a sentence of the revert's body. */
  since: string
  /** The first sentence of the comment on the issue. */
  summary: string
  /** One line of Markdown for each thing seen, with its numbers. */
  lines: string[]
}

/** The signal of indicators that left their band. */
export function regressionSignal(regressions: Regression[]): RevertSignal {
  return {
    indicator: regressions.map((r) => r.metric).join(', '),
    headline: `${regressions[0].metric} left its band`,
    since: 'an indicator it watches left its control band over the deliveries since',
    summary: 'After this change was integrated, an indicator of the factory left its control band.',
    lines: regressions.map(line),
  }
}

/** The body of the revert: the integration, what was seen since, and who decides. */
export function revertBody(w: OpenConfigurationWatch, seen: RevertSignal): string {
  return [
    `The factory integrated a change to its own agent configuration in #${w.pullRequestNumber} (merge commit \`${w.sha.slice(0, 7)}\`) for ${issueRef(w.issueNumber)} (${w.issueTitle}). Its evaluation passed, but ${seen.since}:`,
    '',
    ...seen.lines,
    '',
    `This pull request reverts #${w.pullRequestNumber}. The factory opened it and will not merge it: a person decides, because the indicators are a sample too, and later commits may build on the one it undoes.`,
    '',
  ].join('\n')
}

/** The comment on the issue: the same signal, and the revert when there is one. */
function issueComment(signal: RevertSignal, revertUrl: string | null): string {
  return [
    revertUrl
      ? `${signal.summary} The factory opened ${revertUrl} to revert it; a person reviews and merges it, or closes it.`
      : `${signal.summary} GitHub did not open the revert, so a person decides what to do.`,
    '',
    ...signal.lines,
  ].join('\n')
}

/**
 * A regressed watch: claimed from `watching` before anything is opened, so a second signal on the same
 * integration (another pass, another indicator, a LoopTrace monitor) opens no second revert. A revert GitHub
 * refuses, a label or a comment that fails is written in the detail and never tried again. False when the watch
 * was no longer `watching`, so nothing was opened.
 */
export async function revertWatch(
  deps: ConfigWatchGithub,
  store: ConfigWatchStore,
  w: OpenConfigurationWatch,
  signal: RevertSignal,
): Promise<boolean> {
  const detail = signal.lines.join('\n')
  if (!(await store.claim(w.id, signal.indicator, detail))) return false
  const notes: string[] = [detail]
  let revertUrl: string | null = null
  let token: string
  try {
    token = (await deps.github.installationToken(w.repository)).token
  } catch (error) {
    notes.push(`no revert was opened, no token: ${errorMessage(error)}`)
    await store.finish(w.id, 'reverting', { status: 'reverted', detail: notes.join('\n') })
    return true
  }
  try {
    const made = await deps.api.revertPullRequest(w.repository, token, w.pullRequestNumber, {
      title: `Revert: ${w.issueTitle} (${issueRef(w.issueNumber)}): ${signal.headline}`,
      body: revertBody(w, signal),
    })
    revertUrl = made.url
  } catch (error) {
    notes.push(`no revert was opened: ${errorMessage(error)}`)
  }
  try {
    await deps.issues.ensureLabel(w.repository, token, CONFIG_REGRESSION_LABEL)
    await deps.issues.addLabels(w.repository, token, w.issueNumber, [CONFIG_REGRESSION_LABEL.name])
  } catch (error) {
    notes.push(`the issue was not labelled: ${errorMessage(error)}`)
  }
  try {
    await deps.api.commentOnIssue(
      w.repository,
      token,
      w.issueNumber,
      issueComment(signal, revertUrl),
    )
  } catch (error) {
    notes.push(`the issue got no comment: ${errorMessage(error)}`)
  }
  await store.finish(w.id, 'reverting', {
    status: 'reverted',
    revertUrl,
    detail: notes.join('\n'),
  })
  return true
}

/**
 * Reads each open watch's verdict from the observations and acts on it: a regression opens its revert, a watch
 * that is over with none ends clear, and the others keep waiting. Each watch on its own: one that fails is
 * reported and the pass goes on.
 */
export async function settleWatches(
  deps: ConfigWatchGithub,
  store: ConfigWatchStore,
  open: OpenConfigurationWatch[],
  observations: Observation[],
  now: Date,
  metrics: Record<MetricName, MetricSpec> = METRICS,
  config: ConfigurationWatchConfig = CONFIGURATION_WATCH,
  result: ConfigWatchResult = { started: [], reverted: [], clear: [], waiting: 0, errors: [] },
): Promise<ConfigWatchResult> {
  for (const w of open) {
    try {
      const verdict: WatchVerdict = configurationRegression(
        observations,
        w.integratedAt,
        now,
        metrics,
        config,
      )
      if (verdict.kind === 'regressed') {
        if (await revertWatch(deps, store, w, regressionSignal(verdict.regressions)))
          result.reverted.push(w.id)
      } else if (verdict.kind === 'clear') {
        const detail = `no indicator left its band in ${config.watchDays} days; ${verdict.compared} compared`
        if (await store.finish(w.id, 'watching', { status: 'clear', detail }))
          result.clear.push(w.id)
      } else {
        result.waiting += 1
      }
    } catch (error) {
      result.errors.push({ id: w.id, repository: w.repository, error: errorMessage(error) })
    }
  }
  return result
}

const pullNumber = (url: unknown): number | null => {
  const found = typeof url === 'string' ? /\/pull\/(\d+)$/.exec(url) : null
  return found ? Number(found[1]) : null
}

/**
 * Starts a watch for each integration of held agent configuration the factory made by itself in the last
 * `watchDays`: a `done` event with a merge commit, in the factory's own repository, whose change touches agent
 * configuration (`heldForEvaluation`), in a run with no `handoff`, since a handed-over change is merged by a
 * person. A handoff followed by a `merge` that carries an `evaluation` is the draft a held change waits in, which a
 * passed evaluation then integrated by itself (#1482), so it is watched too. The merge commit is watched once.
 */
export async function startConfigurationWatches(
  db: Database,
  now: Date,
  config: ConfigurationWatchConfig = CONFIGURATION_WATCH,
  ownRepository?: string,
): Promise<number[]> {
  const since = new Date(now.getTime() - config.watchDays * DAY_MS)
  const done = await db
    .select({
      id: stageEvent.id,
      taskId: stageEvent.taskId,
      at: stageEvent.at,
      detail: stageEvent.detail,
      repository: task.repository,
      issueNumber: task.issueNumber,
      pullRequestUrl: task.pullRequestUrl,
    })
    .from(stageEvent)
    .innerJoin(task, eq(task.id, stageEvent.taskId))
    .where(and(eq(stageEvent.stage, 'done'), gte(stageEvent.at, since)))
  const candidates = done.filter((d) => {
    const detail = (d.detail ?? {}) as Record<string, unknown>
    const paths = readFacts(detail.change)?.paths ?? []
    return (
      typeof detail.mergedSha === 'string' &&
      heldForEvaluation(d.repository, paths, ownRepository).length > 0
    )
  })
  if (candidates.length === 0) return []
  const events = await db
    .select({
      id: stageEvent.id,
      taskId: stageEvent.taskId,
      stage: stageEvent.stage,
      detail: stageEvent.detail,
    })
    .from(stageEvent)
    .where(
      inArray(
        stageEvent.taskId,
        candidates.map((c) => c.taskId),
      ),
    )
    .orderBy(asc(stageEvent.id))
  const started: number[] = []
  for (const c of candidates) {
    const earlier = events.filter((e) => e.taskId === c.taskId && e.id < c.id)
    const intake = earlier.map((e) => e.stage).lastIndexOf('intake')
    const run = earlier.slice(Math.max(0, intake))
    const handoff = run.map((e) => e.stage).lastIndexOf('handoff')
    if (handoff >= 0 && !run.slice(handoff).some(mergedByEvaluation)) continue
    const detail = (c.detail ?? {}) as Record<string, unknown>
    const number = pullNumber(detail.pullRequestUrl) ?? pullNumber(c.pullRequestUrl)
    if (number === null) continue
    const made = await db
      .insert(configurationWatch)
      .values({
        taskId: c.taskId,
        repository: c.repository,
        issueNumber: c.issueNumber,
        sha: detail.mergedSha as string,
        pullRequestNumber: number,
        integratedAt: c.at,
      })
      .onConflictDoNothing()
      .returning({ id: configurationWatch.id })
    started.push(...made.map((m) => m.id))
  }
  return started
}

/** A `merge` a passed evaluation entered by itself: `recordMerge` keeps the evaluation's receipt on it. */
function mergedByEvaluation(event: { stage: string; detail: unknown }): boolean {
  if (event.stage !== 'merge') return false
  const detail = (event.detail ?? {}) as Record<string, unknown>
  return typeof detail.evaluation === 'object' && detail.evaluation !== null
}

/** The store of the watches in the database: each change only from the status it expects. */
export function databaseStore(db: Database, now: Date): ConfigWatchStore {
  return {
    async claim(id, indicator, detail) {
      const taken = await db
        .update(configurationWatch)
        .set({ status: 'reverting', indicator, detail })
        .where(and(eq(configurationWatch.id, id), eq(configurationWatch.status, 'watching')))
        .returning({ id: configurationWatch.id })
      return taken.length > 0
    },
    async finish(id, from, fields) {
      const done = await db
        .update(configurationWatch)
        .set({ ...fields, endedAt: now })
        .where(and(eq(configurationWatch.id, id), eq(configurationWatch.status, from)))
        .returning({ id: configurationWatch.id })
      return done.length > 0
    },
  }
}

/**
 * One pass: starts the watches of new integrations, reads the indicators once for every open watch, and settles
 * each. Run by the `measure` cron after it measured.
 */
export async function pollConfigurationWatches(deps: ConfigWatchDeps): Promise<ConfigWatchResult> {
  const now = (deps.now ?? (() => new Date()))()
  const config = deps.config ?? CONFIGURATION_WATCH
  const result: ConfigWatchResult = { started: [], reverted: [], clear: [], waiting: 0, errors: [] }
  result.started = await startConfigurationWatches(deps.db, now, config, deps.ownRepository)
  const open = await deps.db
    .select({
      id: configurationWatch.id,
      repository: configurationWatch.repository,
      issueNumber: configurationWatch.issueNumber,
      issueTitle: task.issueTitle,
      sha: configurationWatch.sha,
      pullRequestNumber: configurationWatch.pullRequestNumber,
      integratedAt: configurationWatch.integratedAt,
    })
    .from(configurationWatch)
    .innerJoin(task, eq(task.id, configurationWatch.taskId))
    .where(eq(configurationWatch.status, 'watching'))
  if (open.length === 0) return result
  const first = Math.min(...open.map((w) => w.integratedAt.getTime()))
  const observations = await loadObservations(
    deps.db,
    new Date(first - config.baselineDays * DAY_MS),
    now,
  )
  return settleWatches(
    deps,
    databaseStore(deps.db, now),
    open,
    observations,
    now,
    deps.metrics,
    config,
    result,
  )
}
