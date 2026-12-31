import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, sql } from 'drizzle-orm'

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
 * does (#1669). The monitor is created once, with a secret the factory generated and keeps sealed, and shared by
 * every watch open while it lives, since LoopTrace dedups it on fields that are the same for each (#2008); a
 * breach LoopTrace delivers, signed with that secret, takes each watch and opens the same revert #1657 opens, with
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
 * The monitor a watch's row already holds, with its secret and threshold. LoopTrace dedups a monitor on its evaluator,
 * operator, threshold, label and filter, which are the same for every watch, so asking it again would answer this
 * monitor and replace its secret, and every delivery signed with the new one would be refused (#2008).
 */
async function heldMonitor(db: Database) {
  const [held] = await db
    .select({
      monitorId: configurationWatchMonitor.monitorId,
      sealedSecret: configurationWatchMonitor.sealedSecret,
      windowSize: configurationWatchMonitor.windowSize,
      breachCount: configurationWatchMonitor.breachCount,
      rateThreshold: configurationWatchMonitor.rateThreshold,
      baselineRate: configurationWatchMonitor.baselineRate,
      baselineOutcomes: configurationWatchMonitor.baselineOutcomes,
    })
    .from(configurationWatchMonitor)
    .where(isNotNull(configurationWatchMonitor.monitorId))
    .orderBy(asc(configurationWatchMonitor.watchId))
    .limit(1)
  return held
}

/**
 * Gives a monitor to every watch still watching that has none. While a row holds a monitor, a watch shares it: its row
 * takes that monitor's id, secret and threshold, and LoopTrace is not asked, so the secret every delivery is signed
 * with stays the one the factory keeps (#2008). Otherwise the monitor is created with a threshold set from the outcomes
 * before the integration (`outcomeMonitorThreshold`). The row and its sealed secret are written first, so a pass that
 * fails, or one that runs again, asks LoopTrace with the same secret, and a watch whose row has a monitor is never
 * asked for again.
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
      const held = await heldMonitor(deps.db)
      if (held) {
        const { monitorId, ...shared } = held
        await deps.db
          .insert(configurationWatchMonitor)
          .values({ watchId: w.id, monitorId, ...shared, error: null })
          .onConflictDoUpdate({
            target: configurationWatchMonitor.watchId,
            set: { monitorId, ...shared, error: null },
          })
        result.created.push({ watchId: w.id, monitorId: monitorId! })
        continue
      }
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
  traceIds: string[],
  integratedAt: Date,
  sentAt: Date,
): Promise<number> {
  const named = new Set(traceIds)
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
 * minutes away is a 401, logged with the monitor and why; a `webhook-id` already decided is a 200 that does nothing, and one still being decided a 409. A signed breach is recorded once and decided by
 * `decideMonitorBreach` for each watch that shares the monitor: a revert goes through `revertWatch`, which takes the watch from `watching`, so an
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
  const holders = await deps.db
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
    .orderBy(asc(configurationWatch.id))
  if (holders.length === 0) return answer(202, 'unknown_monitor')
  if (!deps.sealKey) return answer(503, 'not_configured')
  // Every watch sharing the monitor holds its one secret (#2008); the delivery is recorded under the first watching.
  const first = holders.find((h) => h.status === 'watching') ?? holders[0]
  const secret = openSecret(first.sealedSecret, deps.sealKey)
  const verified = verifyMessage(
    secret,
    { id, timestamp, body, signature },
    Math.floor(now.getTime() / 1000),
  )
  if (!verified.ok) {
    const reason = verified.reason === 'stale' ? 'stale' : 'bad_signature'
    // Without this line only LoopTrace's record shows the 401 (#2008). Never the secret or the signature.
    console.warn(
      JSON.stringify({
        event: 'looptrace_delivery_refused',
        monitorId,
        webhookId: id,
        reason,
        watchIds: holders.map((h) => h.watchId),
      }),
    )
    return answer(401, reason)
  }
  const sentAt = new Date(Number(timestamp) * 1000)
  const taken = await deps.db
    .insert(monitorDelivery)
    .values({ webhookId: id, monitorId, watchId: first.watchId, outcome: 'received', sentAt })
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
    // Each watch sharing the monitor is decided on its own: its integration, its days and its breaching passes.
    const decided: { watchId: number; outcome: DeliveryOutcome; detail: string | null }[] = []
    let asked = false
    for (const known of holders) {
      const after = await breachingAfter(
        deps.db,
        breach.data.data.traceIds,
        known.integratedAt,
        sentAt,
      )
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
        decided.push({
          watchId: known.watchId,
          outcome: decision.reason,
          detail: `${after} breaching passes after the integration`,
        })
        continue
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
      asked = true
      decided.push({
        watchId: known.watchId,
        outcome: opened ? 'reverted' : 'watch_closed',
        detail: null,
      })
    }
    const { outcome, detail } = deliveryOutcome(decided)
    await settle(outcome, detail)
    // 200 once a revert was asked for, whether it opened or the watch was already taken; 202 when none was.
    return answer(asked ? 200 : 202, outcome)
  } catch (error) {
    // Undecided: the delivery is let go, so LoopTrace's retry under the same id is decided again.
    await deps.db.delete(monitorDelivery).where(eq(monitorDelivery.webhookId, id))
    throw error
  }
}

type DeliveryOutcome = 'reverted' | 'watch_closed' | 'outside_window' | 'before_integration'

/**
 * The one outcome a delivery is recorded with, from the decision of each watch sharing the monitor: a revert if any
 * opened, else the decision of the first watch still watching, else `watch_closed`. With more than one watch, the
 * detail names each watch's decision.
 */
function deliveryOutcome(
  decided: { watchId: number; outcome: DeliveryOutcome; detail: string | null }[],
): { outcome: DeliveryOutcome; detail: string | null } {
  const chosen =
    decided.find((d) => d.outcome === 'reverted') ??
    decided.find((d) => d.outcome !== 'watch_closed') ??
    decided[0]
  if (decided.length === 1) return { outcome: chosen.outcome, detail: chosen.detail }
  const detail = decided
    .map((d) => `watch ${d.watchId}: ${d.outcome}${d.detail ? ` (${d.detail})` : ''}`)
    .join('; ')
  return { outcome: chosen.outcome, detail }
}

export type SweepMonitorsDeps = ConfigWatchGithub & {
  db: Database
  looptrace: Pick<LoopTraceMonitors, 'breaches' | 'deleteMonitor'>
  now?: () => Date
  config?: ConfigurationWatchConfig
}

export type SweepMonitorsResult = {
  /** Watches whose revert a breach read from the monitor's `breaches` opened, since no webhook had. */
  reverted: { watchId: number; monitorId: string }[]
  /** Monitors of ended watches deleted in LoopTrace. */
  deleted: { watchId: number; monitorId: string }[]
  /** What this pass could not read or delete; the next pass asks again. */
  errors: { watchId: number; monitorId: string; error: string }[]
}

/** The line the measure cron logs for a sweep, or null when nothing moved or failed. */
export function sweepMonitorsLog(result: SweepMonitorsResult): string | null {
  if (result.reverted.length + result.deleted.length + result.errors.length === 0) return null
  return JSON.stringify({ event: 'configuration_watch_monitor_sweep', ...result })
}

/**
 * The breaching traces LoopTrace lists for a monitor, as the breach its webhook would have carried at `now`.
 * `breaches` answers only trace ids, so the window is the one the monitor was created with, and its value the share
 * of it the listed traces fill.
 */
function listedBreach(
  monitorId: string,
  traceIds: string[],
  row: { windowSize: number; rateThreshold: number },
  now: Date,
): Breach {
  return {
    type: 'monitor.breached',
    timestamp: now.toISOString(),
    data: {
      monitorId,
      evaluatorName: OUTCOME_EVALUATION,
      mode: 'window',
      value: Math.min(1, traceIds.length / row.windowSize),
      rateThreshold: row.rateThreshold,
      windowSize: row.windowSize,
      evaluatedCount: row.windowSize,
      breachCount: traceIds.length,
      traceIds,
    },
  }
}

/** Reads the breaching traces of each watching watch's monitor, and opens the revert a breach there calls for. */
async function pollBreaches(
  deps: SweepMonitorsDeps,
  now: Date,
  result: SweepMonitorsResult,
): Promise<void> {
  const open = await deps.db
    .select({
      monitorId: configurationWatchMonitor.monitorId,
      windowSize: configurationWatchMonitor.windowSize,
      breachCount: configurationWatchMonitor.breachCount,
      rateThreshold: configurationWatchMonitor.rateThreshold,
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
    .where(
      and(
        eq(configurationWatch.status, 'watching'),
        isNotNull(configurationWatchMonitor.monitorId),
      ),
    )
  // A monitor shared by several watches (#2008) is read once, and its breach decided for each of them.
  const read = new Map<string, Promise<string[]>>()
  for (const w of open) {
    const monitorId = w.monitorId!
    try {
      if (!read.has(monitorId)) read.set(monitorId, deps.looptrace.breaches(monitorId))
      const traceIds = await read.get(monitorId)!
      const after = await breachingAfter(deps.db, traceIds, w.integratedAt, now)
      const decision = decideMonitorBreach(
        {
          watch: { status: w.status, integratedAt: w.integratedAt },
          sentAt: now,
          windowSize: w.windowSize,
          breachCount: w.breachCount,
          breachingAfter: after,
        },
        deps.config ?? CONFIGURATION_WATCH,
      )
      if (decision.kind === 'ignore') continue
      const signal = breachSignal(listedBreach(monitorId, traceIds, w, now), w, after)
      signal.lines.push(
        `- Read from the monitor's breaching traces by the factory's own pass: LoopTrace's webhook for it never arrived.`,
      )
      const opened = await revertWatch(
        deps,
        databaseStore(deps.db, now),
        {
          id: w.watchId,
          repository: w.repository,
          issueNumber: w.issueNumber,
          issueTitle: w.issueTitle,
          sha: w.sha,
          pullRequestNumber: w.pullRequestNumber,
          integratedAt: w.integratedAt,
        },
        signal,
      )
      if (opened) result.reverted.push({ watchId: w.watchId, monitorId })
    } catch (error) {
      result.errors.push({ watchId: w.watchId, monitorId, error: errorMessage(error) })
    }
  }
}

/**
 * Deletes the monitor of each watch that ended (`reverted` or `clear`) and clears its id, so the row keeps the
 * threshold it was set with and is never asked again. A monitor a watch still watching shares (#2008) is not deleted:
 * the ended row only lets go of it. A delete LoopTrace refuses (a key without
 * `observability:delete` answers 403) is kept as the row's error and tried by the next pass.
 */
async function deleteEndedMonitors(
  deps: SweepMonitorsDeps,
  result: SweepMonitorsResult,
): Promise<void> {
  const ended = await deps.db
    .select({
      watchId: configurationWatchMonitor.watchId,
      monitorId: configurationWatchMonitor.monitorId,
    })
    .from(configurationWatchMonitor)
    .innerJoin(configurationWatch, eq(configurationWatch.id, configurationWatchMonitor.watchId))
    .where(
      and(
        inArray(configurationWatch.status, ['reverted', 'clear']),
        isNotNull(configurationWatchMonitor.monitorId),
      ),
    )
  const deleted = new Set<string>()
  for (const { watchId, monitorId } of ended) {
    const id = monitorId!
    try {
      const [shared] = await deps.db
        .select({ watchId: configurationWatchMonitor.watchId })
        .from(configurationWatchMonitor)
        .innerJoin(configurationWatch, eq(configurationWatch.id, configurationWatchMonitor.watchId))
        .where(
          and(
            eq(configurationWatchMonitor.monitorId, id),
            eq(configurationWatch.status, 'watching'),
            ne(configurationWatchMonitor.watchId, watchId),
          ),
        )
        .limit(1)
      if (!shared && !deleted.has(id)) {
        await deps.looptrace.deleteMonitor(id)
        deleted.add(id)
      }
      await deps.db
        .update(configurationWatchMonitor)
        .set({ monitorId: null, error: null })
        .where(
          and(
            eq(configurationWatchMonitor.watchId, watchId),
            eq(configurationWatchMonitor.monitorId, id),
          ),
        )
      if (!shared) result.deleted.push({ watchId, monitorId: id })
    } catch (error) {
      const message = errorMessage(error)
      await deps.db
        .update(configurationWatchMonitor)
        .set({ error: message })
        .where(eq(configurationWatchMonitor.watchId, watchId))
      result.errors.push({ watchId, monitorId: id, error: message })
    }
  }
}

/**
 * The `measure` cron's pass over the watches' monitors (#1887). A breach LoopTrace lists for a watching watch's
 * monitor (`GET /monitors/{id}/breaches`) that no webhook delivered opens the same revert, decided as a delivered one is (`decideMonitorBreach`), and
 * `revertWatch` takes the watch, so an integration still gets one revert. Then the monitor of every watch that
 * ended, this pass's reverts included, is deleted, so none keeps firing at a watch that is over.
 */
export async function sweepWatchMonitors(deps: SweepMonitorsDeps): Promise<SweepMonitorsResult> {
  const now = (deps.now ?? (() => new Date()))()
  const result: SweepMonitorsResult = { reverted: [], deleted: [], errors: [] }
  await pollBreaches(deps, now, result)
  await deleteEndedMonitors(deps, result)
  return result
}
