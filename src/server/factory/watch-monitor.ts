import { and, eq, gt, gte, inArray, isNull, lt, lte, sql } from 'drizzle-orm'

import type { Database } from '../db'
import {
  agentRun,
  configurationWatch,
  configurationWatchMonitor,
  monitorDelivery,
  task,
  traceOutcome,
} from '../db/schema'
import {
  decideMonitorBreach,
  outcomeMonitorThreshold,
  type OutcomeMonitorThreshold,
} from '../metrics/config-watch'
import {
  CONFIGURATION_WATCH,
  OUTCOME_MONITOR,
  type ConfigurationWatchConfig,
  type OutcomeMonitorConfig,
} from '../metrics/config'
import {
  breachSchema,
  generateSecret,
  monitorOfSchema,
  openSecret,
  sealSecret,
  verifyMessage,
  type Breach,
} from '../trace/monitor-webhook'
import type { LoopTraceMonitors } from '../trace/monitors'
import { OUTCOME_EVALUATION, SCORED_LABELS } from '../trace/outcome'
import { traceIdOf } from '../trace/spans'
import {
  databaseStore,
  revertWatch,
  type ConfigWatchGithub,
  type RevertSignal,
} from './config-watch'
import { errorMessage } from './error-message'

/**
 * A LoopTrace monitor over the outcome of the factory's passes for each configuration watch, and what its breach
 * does (#1669). The monitor is created once per watch with a secret the factory generated and keeps sealed; a
 * breach LoopTrace delivers, signed with that secret, takes the watch and opens the same revert #1657 opens, with
 * no person in between. Nothing here merges.
 */

const URL_VARIABLE = 'FACTORY_LOOPTRACE_WEBHOOK_URL'
const KEY_VARIABLE = 'FACTORY_LOOPTRACE_WEBHOOK_KEY'
const KEY_MIN_LENGTH = 32

export type WatchMonitorSettings = {
  /** Where LoopTrace posts a breach: the factory's `/api/webhooks/looptrace`, as LoopTrace reaches it. */
  webhookUrl: string
  /** Seals each monitor's secret in the database. */
  sealKey: string
}

/**
 * The settings of the monitors, or null when both variables are unset, which leaves watches without a monitor.
 * One without the other, a key shorter than 32 characters or a URL that is not http or https throws, naming it.
 */
export function watchMonitorSettings(
  env: NodeJS.ProcessEnv = process.env,
): WatchMonitorSettings | null {
  const webhookUrl = env[URL_VARIABLE]?.trim()
  const sealKey = env[KEY_VARIABLE]?.trim()
  if (!webhookUrl && !sealKey) return null
  if (!webhookUrl || !sealKey) {
    throw new Error(`${URL_VARIABLE} and ${KEY_VARIABLE} go together; set both or neither`)
  }
  if (sealKey.length < KEY_MIN_LENGTH) {
    throw new Error(`${KEY_VARIABLE} must be at least ${KEY_MIN_LENGTH} characters`)
  }
  let url: URL
  try {
    url = new URL(webhookUrl)
  } catch {
    throw new Error(`${URL_VARIABLE} is not a URL`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${URL_VARIABLE} must be http or https`)
  }
  return { webhookUrl: url.toString(), sealKey }
}

export type EnsureMonitorsDeps = {
  db: Database
  looptrace: LoopTraceMonitors
  settings: WatchMonitorSettings
  monitor?: OutcomeMonitorConfig
}

export type EnsureMonitorsResult = {
  created: { watchId: number; monitorId: string }[]
  /** The watches LoopTrace has no monitor for after this pass, with why. The next pass asks again. */
  errors: { watchId: number; error: string }[]
}

/** The line the measure cron logs for a pass, or null when nothing was created or failed. Never a secret. */
export function ensureMonitorsLog(result: EnsureMonitorsResult): string | null {
  if (result.created.length === 0 && result.errors.length === 0) return null
  return JSON.stringify({ event: 'configuration_watch_monitor', ...result })
}

/**
 * The outcomes of the factory's passes that settled in the days before an integration, and how many were bad. Only
 * scored ones: a `cancelled` pass is neither good nor bad work (#1847).
 */
async function outcomesBefore(
  db: Database,
  integratedAt: Date,
  days: number,
): Promise<{ bad: number; total: number }> {
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      bad: sql<number>`(count(*) filter (where ${traceOutcome.score} < 1))::int`,
    })
    .from(traceOutcome)
    .where(
      and(
        gte(traceOutcome.at, new Date(integratedAt.getTime() - days * 86_400_000)),
        lt(traceOutcome.at, integratedAt),
        inArray(traceOutcome.outcome, [...SCORED_LABELS]),
      ),
    )
  return { bad: counts?.bad ?? 0, total: counts?.total ?? 0 }
}

/**
 * Creates the monitor of every watch still watching that has none, its threshold set from the outcomes before the
 * integration (`outcomeMonitorThreshold`). The row and its sealed secret are written
 * first, so a pass that fails, or one that runs again, asks LoopTrace with the same secret, and a watch whose row
 * has a monitor is never asked for again.
 */
export async function ensureWatchMonitors(deps: EnsureMonitorsDeps): Promise<EnsureMonitorsResult> {
  const monitor = deps.monitor ?? OUTCOME_MONITOR
  const result: EnsureMonitorsResult = { created: [], errors: [] }
  const watches = await deps.db
    .select({ id: configurationWatch.id, integratedAt: configurationWatch.integratedAt })
    .from(configurationWatch)
    .leftJoin(
      configurationWatchMonitor,
      eq(configurationWatchMonitor.watchId, configurationWatch.id),
    )
    .where(
      and(eq(configurationWatch.status, 'watching'), isNull(configurationWatchMonitor.monitorId)),
    )
  let evaluatorId: string | undefined
  for (const w of watches) {
    try {
      const threshold = outcomeMonitorThreshold(
        await outcomesBefore(deps.db, w.integratedAt, monitor.baselineDays),
        monitor,
      )
      await deps.db
        .insert(configurationWatchMonitor)
        .values({
          watchId: w.id,
          sealedSecret: sealSecret(generateSecret(), deps.settings.sealKey),
          ...threshold,
          rateThreshold: threshold.breachCount / threshold.windowSize,
        })
        .onConflictDoNothing()
      const [row] = await deps.db
        .select()
        .from(configurationWatchMonitor)
        .where(eq(configurationWatchMonitor.watchId, w.id))
      evaluatorId ??= await deps.looptrace.outcomeEvaluator()
      const monitorId = await deps.looptrace.createMonitor({
        evaluatorId,
        operator: 'lt',
        threshold: 1,
        severity: 'critical',
        windowSize: row.windowSize,
        // From the integers, not the stored real: LoopTrace breaches at a share equal to it, and a rounded one could
        // sit just above k / n.
        rateThreshold: row.breachCount / row.windowSize,
        webhookUrl: deps.settings.webhookUrl,
        webhookSecret: openSecret(row.sealedSecret, deps.settings.sealKey),
      })
      await deps.db
        .update(configurationWatchMonitor)
        .set({ monitorId, error: null })
        .where(
          and(
            eq(configurationWatchMonitor.watchId, w.id),
            isNull(configurationWatchMonitor.monitorId),
          ),
        )
      result.created.push({ watchId: w.id, monitorId })
    } catch (error) {
      const message = errorMessage(error)
      await deps.db
        .update(configurationWatchMonitor)
        .set({ error: message })
        .where(eq(configurationWatchMonitor.watchId, w.id))
      result.errors.push({ watchId: w.id, error: message })
    }
  }
  return result
}

export type MonitorDeliveryDeps = ConfigWatchGithub & {
  db: Database
  /** `FACTORY_LOOPTRACE_WEBHOOK_KEY`, which opens the monitor's secret. */
  sealKey: string | undefined
  now?: () => Date
  config?: ConfigurationWatchConfig
}

/** The largest body a breach may have: 100 trace ids and the monitor's fields fit many times over. */
const BODY_LIMIT = 64 * 1024

const answer = (status: number, outcome: string) => Response.json({ outcome }, { status })

const percent = (share: number | null) =>
  share === null ? 'an unknown share' : `${Math.round(share * 100)}%`

/** The signal of a breach, as the revert and the issue say it: the monitor, its window and its value. */
export function breachSignal(
  breach: Breach,
  threshold: OutcomeMonitorThreshold,
  breachingAfter: number,
): RevertSignal {
  const d = breach.data
  const { windowSize: n, breachCount: k, baselineRate: p0, baselineOutcomes } = threshold
  const from =
    baselineOutcomes >= OUTCOME_MONITOR.minOutcomes
      ? `the ${baselineOutcomes} outcomes of the ${OUTCOME_MONITOR.baselineDays} days before the integration`
      : `the fallback rate, since the ${OUTCOME_MONITOR.baselineDays} days before the integration held only ${baselineOutcomes} outcomes`
  return {
    indicator: `looptrace_monitor:${d.monitorId}`,
    headline: `the LoopTrace ${OUTCOME_EVALUATION} monitor breached`,
    since: `the LoopTrace monitor over the outcome of its passes breached since`,
    summary: `After this change was integrated, the LoopTrace monitor over the outcome of the factory's passes breached.`,
    lines: [
      `- LoopTrace monitor \`${d.monitorId}\` over the \`${d.evaluatorName}\` evaluation: ${percent(d.value)} of the last ${d.evaluatedCount} passes with an outcome did not end released, and ${breachingAfter} of them were recorded after the integration.`,
      `- Its threshold: k = ${k} bad passes of n = ${n}, the smallest count a window reaches with a chance of at most ${OUTCOME_MONITOR.alpha} when passes go bad at p0 = ${p0.toFixed(3)}, from ${from}.`,
    ],
  }
}

/** The breaching traces of a breach that are passes the factory recorded after the integration and before it was sent. */
async function breachingAfter(
  db: Database,
  breach: Breach,
  integratedAt: Date,
  sentAt: Date,
): Promise<number> {
  const named = new Set(breach.data.traceIds)
  if (named.size === 0) return 0
  const runs = await db
    .select({ id: agentRun.id })
    .from(agentRun)
    .where(and(gt(agentRun.at, integratedAt), lte(agentRun.at, sentAt)))
  return runs.filter((r) => named.has(traceIdOf(r.id))).length
}

/**
 * One delivery of a watch's monitor. An unsigned post is a 400; a monitor the factory does not know is a 202 that
 * records and does nothing, since no secret can prove who sent it; a bad signature or a timestamp more than five
 * minutes away is a 401; a `webhook-id` already decided is a 200 that does nothing, and one still being decided a 409. A signed breach is recorded once and decided by
 * `decideMonitorBreach`: a revert goes through `revertWatch`, which takes the watch from `watching`, so an
 * integration gets one revert whatever else asks for it.
 */
export async function handleMonitorDelivery(
  request: Request,
  deps: MonitorDeliveryDeps,
): Promise<Response> {
  const now = (deps.now ?? (() => new Date()))()
  const id = request.headers.get('webhook-id')
  const timestamp = request.headers.get('webhook-timestamp')
  const signature = request.headers.get('webhook-signature')
  if (!id || !timestamp || !signature) return answer(400, 'unsigned')
  const body = await request.text()
  if (body.length > BODY_LIMIT) return answer(413, 'too_large')
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return answer(400, 'not_json')
  }
  const named = monitorOfSchema.safeParse(json)
  if (!named.success) return answer(400, 'no_monitor')
  const monitorId = named.data.data.monitorId
  const [known] = await deps.db
    .select({
      sealedSecret: configurationWatchMonitor.sealedSecret,
      windowSize: configurationWatchMonitor.windowSize,
      breachCount: configurationWatchMonitor.breachCount,
      baselineRate: configurationWatchMonitor.baselineRate,
      baselineOutcomes: configurationWatchMonitor.baselineOutcomes,
      watchId: configurationWatch.id,
      status: configurationWatch.status,
      repository: configurationWatch.repository,
      issueNumber: configurationWatch.issueNumber,
      issueTitle: task.issueTitle,
      sha: configurationWatch.sha,
      pullRequestNumber: configurationWatch.pullRequestNumber,
      integratedAt: configurationWatch.integratedAt,
    })
    .from(configurationWatchMonitor)
    .innerJoin(configurationWatch, eq(configurationWatch.id, configurationWatchMonitor.watchId))
    .innerJoin(task, eq(task.id, configurationWatch.taskId))
    .where(eq(configurationWatchMonitor.monitorId, monitorId))
  if (!known) return answer(202, 'unknown_monitor')
  if (!deps.sealKey) return answer(503, 'not_configured')
  const secret = openSecret(known.sealedSecret, deps.sealKey)
  const verified = verifyMessage(
    secret,
    { id, timestamp, body, signature },
    Math.floor(now.getTime() / 1000),
  )
  if (!verified.ok) return answer(401, verified.reason === 'stale' ? 'stale' : 'bad_signature')
  const sentAt = new Date(Number(timestamp) * 1000)
  const taken = await deps.db
    .insert(monitorDelivery)
    .values({ webhookId: id, monitorId, watchId: known.watchId, outcome: 'received', sentAt })
    .onConflictDoNothing()
    .returning({ webhookId: monitorDelivery.webhookId })
  if (taken.length === 0) {
    // A retry of a delivery already decided is answered 2xx with nothing done, so LoopTrace stops sending it. One
    // still being decided is a 409, and LoopTrace's next retry finds it decided, or let go if it failed.
    const [held] = await deps.db
      .select({ outcome: monitorDelivery.outcome })
      .from(monitorDelivery)
      .where(eq(monitorDelivery.webhookId, id))
    return held?.outcome === 'received' ? answer(409, 'in_progress') : answer(200, 'replayed')
  }
  const settle = async (
    outcome: (typeof monitorDelivery.$inferInsert)['outcome'],
    detail: string | null,
  ) => {
    await deps.db
      .update(monitorDelivery)
      .set({ outcome, detail })
      .where(eq(monitorDelivery.webhookId, id))
  }
  try {
    const breach = breachSchema.safeParse(json)
    if (!breach.success) {
      await settle('not_a_breach', 'the body is not the breach of a window monitor')
      return answer(202, 'not_a_breach')
    }
    const after = await breachingAfter(deps.db, breach.data, known.integratedAt, sentAt)
    const decision = decideMonitorBreach(
      {
        watch: { status: known.status, integratedAt: known.integratedAt },
        sentAt,
        windowSize: known.windowSize,
        breachCount: known.breachCount,
        breachingAfter: after,
      },
      deps.config ?? CONFIGURATION_WATCH,
    )
    if (decision.kind === 'ignore') {
      await settle(decision.reason, `${after} breaching passes after the integration`)
      return answer(202, decision.reason)
    }
    const opened = await revertWatch(
      deps,
      databaseStore(deps.db, now),
      {
        id: known.watchId,
        repository: known.repository,
        issueNumber: known.issueNumber,
        issueTitle: known.issueTitle,
        sha: known.sha,
        pullRequestNumber: known.pullRequestNumber,
        integratedAt: known.integratedAt,
      },
      breachSignal(
        breach.data,
        {
          windowSize: known.windowSize,
          breachCount: known.breachCount,
          baselineRate: known.baselineRate,
          baselineOutcomes: known.baselineOutcomes,
        },
        after,
      ),
    )
    await settle(opened ? 'reverted' : 'watch_closed', null)
    return answer(200, opened ? 'reverted' : 'watch_closed')
  } catch (error) {
    // Undecided: the delivery is let go, so LoopTrace's retry under the same id is decided again.
    await deps.db.delete(monitorDelivery).where(eq(monitorDelivery.webhookId, id))
    throw error
  }
}
