import type { Server } from 'node:http'

import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentRun,
  configurationWatch,
  configurationWatchMonitor,
  ingress,
  monitorDelivery,
  task,
} from '../db/schema'
import type { GithubApp } from '../github/app'
import { exportTrace } from '../trace/export'
import { generateSecret, openSecret, sealSecret } from '../trace/monitor-webhook'
import { looptraceMonitors } from '../trace/monitors'
import { outcomeToOtlp, type OutcomeLabel } from '../trace/outcome'
import { passToOtlp } from '../trace/spans'
import { FakeGithub } from '../../test/fake-github'
import {
  close,
  DELETE_SCOPES,
  listen,
  readBody,
  startLoopTrace,
  type RealLoopTrace,
} from '../../test/real-looptrace'

import { ensureWatchMonitors, handleMonitorDelivery, sweepWatchMonitors } from './watch-monitor'

/**
 * Criterion 5 of the configuration watch (#1657, #1669) against a real LoopTrace: after the factory integrated held
 * agent configuration, LoopTrace's own monitor over the outcomes of the passes that followed breaches, LoopTrace
 * signs and sends the webhook, and the factory opens the revert with no person in between. Only GitHub is a fake.
 */

const FACTORY = 'getloopscale/loopfactory'
const MERGE = 'merge0001abcdef'
const SEAL_KEY = 'a sealing key of at least thirty-two characters'
const WORKSPACE = 'ws-loopfactory-drill'
/** LoopTrace evaluates its monitors every 15 s and retries a refused delivery after 24 to 36 s. */
const WAIT_MS = 90_000

type Received = {
  id: string
  timestamp: string
  signature: string
  body: string
  status: number
  outcome: string
}

let looptrace: RealLoopTrace
let receiver: Server
let webhookUrl: string
let key: string
/** The drill workspace's second key, holding only `observability:delete` (#1925). */
let deleteKey: string
const received: Received[] = []
const api = new FakeGithub()
const github: GithubApp = { installationToken: async () => ({ token: 't', expiresAt: new Date() }) }

const deliver = (request: Request) =>
  handleMonitorDelivery(request, {
    db: getDb(),
    github,
    api,
    issues: { ensureLabel: async () => {}, addLabels: async () => {} },
    sealKey: SEAL_KEY,
  })

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await getPool().query(
    'truncate table monitor_delivery, configuration_watch_monitor, configuration_watch, trace_outcome, agent_run, stage_event, task, ingress restart identity cascade',
  )
  api.repo(FACTORY).pullRequest({
    number: 12,
    headRef: 'factory/1',
    baseRef: 'workspace',
    state: 'closed',
    merged: true,
    mergeCommitSha: MERGE,
  })

  // The factory's webhook, as LoopTrace reaches it: a real listener in front of `handleMonitorDelivery`.
  const front = await listen((request, response) => {
    void (async () => {
      const body = (await readBody(request)).toString('utf8')
      const headers = new Headers()
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers.set(name, value)
      }
      const answer = await deliver(
        new Request(`${webhookUrl}`, { method: request.method, headers, body }),
      )
      const { outcome } = (await answer.clone().json()) as { outcome: string }
      received.push({
        id: headers.get('webhook-id') ?? '',
        timestamp: headers.get('webhook-timestamp') ?? '',
        signature: headers.get('webhook-signature') ?? '',
        body,
        status: answer.status,
        outcome,
      })
      response.writeHead(answer.status, { 'content-type': 'application/json' })
      response.end(await answer.text())
    })().catch((error: unknown) => {
      response.writeHead(500).end(String(error))
    })
  })
  receiver = front.server
  webhookUrl = `${front.origin}/api/webhooks/looptrace`

  looptrace = await startLoopTrace({ allowedHosts: ['127.0.0.1'] })
  key = await looptrace.mintKey(WORKSPACE)
  deleteKey = await looptrace.mintKey(WORKSPACE, DELETE_SCOPES)
}, 300_000)

afterAll(async () => {
  await looptrace?.stop()
  if (receiver) await close(receiver)
  await getStorageManager().dispose()
})

const env = () => ({
  FACTORY_TRACE_BASE_URL: looptrace.base,
  FACTORY_TRACE_TOKEN: key,
  FACTORY_TRACE_DELETE_TOKEN: deleteKey,
})

/** The watch `startConfigurationWatches` writes for the factory's own integration of pull request 12. */
async function watch(integratedAt: Date): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: 'drill-1',
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'c',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: FACTORY,
      issueNumber: 41,
      issueTitle: 'Tighten the builder prompt',
      stage: 'done',
      pullRequestUrl: `https://github.com/${FACTORY}/pull/12`,
    })
    .returning({ id: task.id })
  const [w] = await db
    .insert(configurationWatch)
    .values({
      taskId: t.id,
      repository: FACTORY,
      issueNumber: 41,
      sha: MERGE,
      pullRequestNumber: 12,
      integratedAt,
    })
    .returning({ id: configurationWatch.id })
  return w.id
}

/**
 * `count` passes of a task after the integration, each exported to LoopTrace as the `export-trace` job sends it:
 * the pass, then its outcome on the same trace.
 */
async function passesWithOutcome(count: number, label: OutcomeLabel): Promise<void> {
  const db = getDb()
  const [t] = await db.select().from(task).limit(1)
  for (let i = 0; i < count; i++) {
    const at = new Date()
    const [run] = await db
      .insert(agentRun)
      .values({
        taskId: t.id,
        role: 'builder',
        harness: 'claude-code',
        model: 'default',
        attempt: 1,
        durationMs: 1_000,
        ok: true,
        at,
      })
      .returning()
    const sent = await exportTrace(
      passToOtlp(run, { id: t.id, repository: FACTORY, issueNumber: 41 }, [
        { seq: 1, kind: 'message', tool: null, content: 'done', at },
      ]),
      env(),
    )
    expect(sent).toBe(true)
    await exportTrace(
      outcomeToOtlp(run.id, t.id, {
        label,
        score: label === 'released' ? 1 : 0,
        reason: `the task ${label === 'released' ? 'was released' : 'was sent back'}`,
        at,
      }),
      env(),
    )
  }
}

/** What LoopTrace holds, for a wait that ran out: its monitors, its verdicts by name, and its log. */
async function diagnosis(): Promise<string> {
  const monitors = await looptrace.db.query(
    'select id, workspace_id, enabled, webhook_url is not null as has_webhook, webhook_armed_at, alert_state, window_size, rate_threshold, threshold, operator from monitors',
  )
  const verdicts = await looptrace.db.query(
    'select workspace_id, name, count(*)::int as verdicts, count(distinct trace_id)::int as traces, min(score) as min, max(score) as max from span_evaluations group by 1, 2',
  )
  const deliveries = await looptrace.db.query(
    'select id, status, attempts, last_response_status, last_error from monitor_webhook_deliveries',
  )
  const log = (await looptrace.logs())
    .split('\n')
    .filter((line) => !line.includes('"spans_ingested"'))
    .join('\n')
  return JSON.stringify(
    { monitors: monitors.rows, verdicts: verdicts.rows, deliveries: deliveries.rows, received },
    null,
    2,
  ).concat('\n', log)
}

async function until<T>(what: string, read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + WAIT_MS
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) {
      throw new Error(`waited ${WAIT_MS} ms for ${what}\n${await diagnosis()}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

const monitorState = async (monitorId: string) =>
  (await looptrace.db.query('select alert_state from monitors where id = $1', [monitorId])).rows[0]
    ?.alert_state as string | undefined

it(
  "LoopTrace's monitor breaches over the passes after the integration, and its signed webhook opens one revert",
  async () => {
    const watchId = await watch(new Date(Date.now() - 60 * 60_000))

    // The measure cron's pass: the outcome evaluator and the watch's monitor, created in LoopTrace through the edge.
    const ensured = await ensureWatchMonitors({
      db: getDb(),
      looptrace: looptraceMonitors(looptrace.base, env()),
      settings: { webhookUrl, sealKey: SEAL_KEY },
    })
    if (ensured.errors.length > 0) {
      throw new Error(
        `LoopTrace refused the monitor: ${JSON.stringify(ensured.errors)}\n${await diagnosis()}`,
      )
    }
    expect(ensured.created).toHaveLength(1)
    const { monitorId } = ensured.created[0]
    const [row] = await getDb()
      .select()
      .from(configurationWatchMonitor)
      .where(eq(configurationWatchMonitor.watchId, watchId))
    // No outcomes before the integration: the fallback rate, so k = 17 of n = 30.
    expect(row).toMatchObject({ windowSize: 30, breachCount: 17 })
    const secret = openSecret(row.sealedSecret, SEAL_KEY)

    // First the factory holds a secret other than the one LoopTrace signs with: its check must refuse the delivery.
    await getDb()
      .update(configurationWatchMonitor)
      .set({ sealedSecret: sealSecret(generateSecret(), SEAL_KEY) })
      .where(eq(configurationWatchMonitor.watchId, watchId))

    // 30 passes after the integration, 20 of them sent back: 67% of the window, over k / n = 57%.
    await passesWithOutcome(10, 'released')
    await passesWithOutcome(20, 'sent_back')

    const refused = await until('the first delivery', async () => received[0])
    expect(refused).toMatchObject({ status: 401, outcome: 'bad_signature' })
    expect(refused.signature).toMatch(/^v1,[A-Za-z0-9+/]+={0,2}$/)
    expect(api.callsTo('revertPullRequest')).toHaveLength(0)
    expect(await getDb().select().from(monitorDelivery)).toEqual([])

    // The factory's secret is the monitor's again; LoopTrace's retry, under the same webhook-id, opens the revert.
    await getDb()
      .update(configurationWatchMonitor)
      .set({ sealedSecret: sealSecret(secret, SEAL_KEY) })
      .where(eq(configurationWatchMonitor.watchId, watchId))
    const accepted = await until('the retried delivery', async () => received[1])
    expect(accepted).toMatchObject({ id: refused.id, status: 200, outcome: 'reverted' })
    const breach = JSON.parse(accepted.body) as { type: string; data: Record<string, unknown> }
    expect(breach).toMatchObject({
      type: 'monitor.breached',
      data: {
        monitorId,
        workspaceId: WORKSPACE,
        evaluatorName: 'outcome',
        mode: 'window',
        windowSize: 30,
        evaluatedCount: 30,
        breachCount: 20,
      },
    })
    expect(breach.data.traceIds).toHaveLength(20)

    const reverts = api.answered('revertPullRequest')
    expect(reverts).toHaveLength(1)
    expect(reverts[0][0]).toBe(12)
    expect(reverts[0][1].body).toContain(`\`${monitorId}\``)
    expect(reverts[0][1].body).toContain('67% of the last 30 passes')
    expect(reverts[0][1].body).toContain('20 of them were recorded after the integration')
    expect(api.callsTo('mergePullRequest')).toHaveLength(0)
    const [reverted] = await getDb()
      .select()
      .from(configurationWatch)
      .where(eq(configurationWatch.id, watchId))
    expect(reverted).toMatchObject({
      status: 'reverted',
      indicator: `looptrace_monitor:${monitorId}`,
    })

    // LoopTrace recorded the delivery as delivered on its second try.
    const deliveries = await fetch(`${looptrace.base}/monitors/${monitorId}/deliveries`, {
      headers: { authorization: `Bearer ${key}` },
    })
    expect(deliveries.status).toBe(200)
    expect(((await deliveries.json()) as { deliveries: unknown[] }).deliveries).toEqual([
      expect.objectContaining({ id: refused.id, status: 'delivered', attempts: 2 }),
    ])

    // The same message again, byte for byte: decided, so nothing more.
    const replay = await deliver(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'webhook-id': accepted.id,
          'webhook-timestamp': accepted.timestamp,
          'webhook-signature': accepted.signature,
        },
        body: accepted.body,
      }),
    )
    expect(await replay.json()).toEqual({ outcome: 'replayed' })

    // The window recovers, then breaches again: LoopTrace's second delivery, a new message, opens nothing.
    await passesWithOutcome(30, 'released')
    await until('the monitor to leave its breach', async () =>
      (await monitorState(monitorId)) === 'ok' ? true : undefined,
    )
    await passesWithOutcome(30, 'sent_back')
    const second = await until('the second delivery', async () => received[2])
    expect(second.id).not.toBe(refused.id)
    // A 2xx: LoopTrace records it delivered and never sends it again.
    expect(second).toMatchObject({ status: 202, outcome: 'watch_closed' })
    expect(api.answered('revertPullRequest')).toHaveLength(1)
    expect(api.callsTo('mergePullRequest')).toHaveLength(0)
    expect(received).toHaveLength(3)
    expect(
      (await getDb().select().from(monitorDelivery)).map((d) => [d.webhookId, d.outcome]),
    ).toEqual(
      expect.arrayContaining([
        [refused.id, 'reverted'],
        [second.id, 'watch_closed'],
      ]),
    )

    // The breaching traces and the breach window answer what the factory reads, the window only with `?window=`,
    // and the measure pass deletes the ended watch's monitor (#1887): LoopTrace no longer lists it. The client is
    // given the env with both keys, so the reads go with the main key and the delete with the delete key (#1925).
    const client = looptraceMonitors(looptrace.base, env())
    expect((await client.breaches(monitorId)).length).toBeGreaterThan(0)
    const window = await client.breachWindow(monitorId, 3600)
    expect(window).toMatchObject({ monitorExists: true, windowSeconds: 3600 })
    expect(window.evaluatedCount).toBeGreaterThanOrEqual(window.breachCount)
    const bare = await fetch(`${looptrace.base}/monitors/${monitorId}/breach-window`, {
      headers: { authorization: `Bearer ${key}` },
    })
    expect(bare.status).toBe(400)
    const swept = await sweepWatchMonitors({
      db: getDb(),
      looptrace: client,
      github,
      api,
      issues: { ensureLabel: async () => {}, addLabels: async () => {} },
    })
    expect(swept.errors).toEqual([])
    expect(swept.deleted).toEqual([{ watchId, monitorId }])
    expect(await client.listMonitors()).not.toContain(monitorId)
    expect(api.answered('revertPullRequest')).toHaveLength(1)
  },
  6 * 60_000,
)
