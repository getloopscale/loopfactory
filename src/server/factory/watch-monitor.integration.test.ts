import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentRun,
  configurationWatch,
  configurationWatchMonitor,
  ingress,
  monitorDelivery,
  task,
  traceOutcome,
} from '../db/schema'
import type { GithubApp } from '../github/app'
import { openSecret, signMessage } from '../trace/monitor-webhook'
import { looptraceMonitors } from '../trace/monitors'
import { traceIdOf } from '../trace/spans'
import { FakeGithub } from '../../test/fake-github'
import { STUB_BASE, stubLoopTrace } from '../../test/looptrace-stub'

import { ensureWatchMonitors, handleMonitorDelivery, sweepWatchMonitors } from './watch-monitor'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

const FACTORY = 'getloopscale/loopfactory'
const MERGE = 'merge0001abcdef'
const SECOND = 'merge0002abcdef'
const INTEGRATED = new Date('2026-12-10T12:00:00Z')
const NOW = new Date('2026-12-12T12:00:00Z')
const SEAL_KEY = 'a sealing key of at least thirty-two characters'
const WEBHOOK = 'http://127.0.0.1:3000/api/webhooks/looptrace'

let api = new FakeGithub()
/** The workspace's two keys (#1925): read and write, and one that only deletes. */
const KEYS = { main: 'loopscale_live_main', delete: 'loopscale_live_delete' }
const ENV = { FACTORY_TRACE_TOKEN: KEYS.main, FACTORY_TRACE_DELETE_TOKEN: KEYS.delete }
let stub = stubLoopTrace({ keys: KEYS })
let seeded = 0
const github: GithubApp = { installationToken: async () => ({ token: 't', expiresAt: new Date() }) }

beforeEach(async () => {
  await getPool().query(
    'truncate table monitor_delivery, configuration_watch_monitor, configuration_watch, agent_run, stage_event, task, ingress restart identity cascade',
  )
  api = new FakeGithub()
  api.repo(FACTORY).pullRequest({
    number: 12,
    headRef: 'factory/1',
    baseRef: 'workspace',
    state: 'closed',
    merged: true,
    mergeCommitSha: MERGE,
  })
  api.repo(FACTORY).pullRequest({
    number: 13,
    headRef: 'factory/2',
    baseRef: 'workspace',
    state: 'closed',
    merged: true,
    mergeCommitSha: SECOND,
  })
  stub = stubLoopTrace({ keys: KEYS })
})

/** A watch of the factory's own integration of pull request 12, as `startConfigurationWatches` writes it. */
async function watch(sha = MERGE, pullRequestNumber = sha === SECOND ? 13 : 12): Promise<number> {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `wm-${++seeded}`,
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
      issueNumber: 40 + seeded,
      issueTitle: 'Tighten the builder prompt',
      stage: 'done',
      pullRequestUrl: `https://github.com/${FACTORY}/pull/${pullRequestNumber}`,
    })
    .returning({ id: task.id })
  const [w] = await db
    .insert(configurationWatch)
    .values({
      taskId: t.id,
      repository: FACTORY,
      issueNumber: 40 + seeded,
      sha,
      pullRequestNumber,
      integratedAt: INTEGRATED,
    })
    .returning({ id: configurationWatch.id })
  return w.id
}

/** `count` passes recorded at `at`, as LoopTrace names their traces. */
async function passes(count: number, at: Date): Promise<string[]> {
  const rows = await getDb()
    .insert(agentRun)
    .values(
      Array.from({ length: count }, () => ({
        role: 'builder' as const,
        harness: 'claude-code',
        attempt: 1,
        durationMs: 1,
        ok: true,
        at,
      })),
    )
    .returning({ id: agentRun.id })
  return rows.map((r) => traceIdOf(r.id))
}

const ensure = () =>
  ensureWatchMonitors({
    db: getDb(),
    looptrace: looptraceMonitors(STUB_BASE, ENV, stub.fetch),
    settings: { webhookUrl: WEBHOOK, sealKey: SEAL_KEY },
  })

/** The monitor LoopTrace holds for the first watch, with the secret the factory gave it. */
async function monitored(): Promise<{ monitorId: string; secret: string }> {
  await watch()
  await ensure()
  const [m] = stub.monitors
  return { monitorId: m.id, secret: String(m.request.webhookSecret) }
}

/** The body loop-trace `monitor-alerts.ts` builds for the breach of a window monitor. */
const breachBody = (monitorId: string, traceIds: string[]) =>
  JSON.stringify({
    type: 'monitor.breached',
    timestamp: NOW.toISOString(),
    data: {
      monitorId,
      workspaceId: 'ws_1',
      evaluatorId: 'ev_1',
      evaluatorName: 'outcome',
      severity: 'critical',
      operator: 'lt',
      threshold: 1,
      mode: 'window',
      value: traceIds.length / 30,
      rateThreshold: 17 / 30,
      windowSize: 30,
      evaluatedCount: 30,
      breachCount: traceIds.length,
      traceIds,
    },
  })

function post(
  body: string,
  sign: { secret: string; id?: string; at?: Date; signature?: string } | null,
): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (sign) {
    const id = sign.id ?? 'msg_1'
    const timestamp = String(Math.floor((sign.at ?? NOW).getTime() / 1000))
    headers['webhook-id'] = id
    headers['webhook-timestamp'] = timestamp
    headers['webhook-signature'] =
      sign.signature ?? signMessage(sign.secret, { id, timestamp, body })
  }
  return new Request(WEBHOOK, { method: 'POST', headers, body })
}

const deliver = (request: Request) =>
  handleMonitorDelivery(request, {
    db: getDb(),
    github,
    api,
    issues: { ensureLabel: async () => {}, addLabels: async () => {} },
    sealKey: SEAL_KEY,
    now: () => NOW,
  })

const watches = () => getDb().select().from(configurationWatch)
const deliveries = () => getDb().select().from(monitorDelivery)

describe('ensureWatchMonitors', () => {
  it('two watches share one monitor and its secret, and a second pass asks LoopTrace for none', async () => {
    const first = await watch()
    const second = await watch(SECOND)

    const result = await ensure()
    const calls = stub.calls.length
    await ensure()

    // LoopTrace dedups on the evaluator, operator, threshold, label and filter, the same for every watch: asking it
    // for the second watch would answer the first's monitor and replace its secret (#2008).
    expect(result.errors).toEqual([])
    expect([...result.created].sort((a, b) => a.watchId - b.watchId)).toEqual([
      { watchId: first, monitorId: 'mon_1' },
      { watchId: second, monitorId: 'mon_1' },
    ])
    expect(stub.calls).toHaveLength(calls)
    expect(stub.evaluators.map((e) => e.name)).toEqual(['outcome'])
    expect(stub.monitors).toHaveLength(1)
    expect(stub.monitors[0].request).toMatchObject({
      evaluatorId: stub.evaluators[0].id,
      operator: 'lt',
      threshold: 1,
      windowSize: 30,
      rateThreshold: 17 / 30,
      webhookUrl: WEBHOOK,
    })
    const rows = await getDb().select().from(configurationWatchMonitor)
    expect(rows.map((r) => r.monitorId)).toEqual(['mon_1', 'mon_1'])
    expect(rows.map((r) => r.error)).toEqual([null, null])
    const secret = String(stub.monitors[0].request.webhookSecret)
    expect(rows.map((r) => openSecret(r.sealedSecret, SEAL_KEY))).toEqual([secret, secret])
    for (const r of rows) expect(r.sealedSecret).not.toContain(secret.slice(6))
  })

  it('a watch opened later takes the monitor already held instead of asking LoopTrace again', async () => {
    const first = await watch()
    await ensure()
    const calls = stub.calls.length
    const second = await watch(SECOND)

    const result = await ensure()

    expect(result).toEqual({ created: [{ watchId: second, monitorId: 'mon_1' }], errors: [] })
    expect(stub.calls).toHaveLength(calls)
    const rows = await getDb().select().from(configurationWatchMonitor)
    const held = rows.find((r) => r.watchId === first)!
    expect(rows.find((r) => r.watchId === second)).toMatchObject({
      monitorId: 'mon_1',
      sealedSecret: held.sealedSecret,
      windowSize: held.windowSize,
      breachCount: held.breachCount,
    })
  })

  it('sets k from the bad rate of the outcomes in the 14 days before the integration', async () => {
    await watch()
    const runs = await passes(61, new Date('2026-12-05T10:00:00Z'))
    const ids = (await getDb().select({ id: agentRun.id }).from(agentRun)).map((r) => r.id)
    expect(runs).toHaveLength(ids.length)
    // 30 bad of 60 inside the days before (p0 = 0.5, so k = 20), and one bad outcome before them that is not read.
    await getDb()
      .insert(traceOutcome)
      .values(
        ids.map((runId, i) => ({
          runId,
          outcome: i % 2 === 0 ? ('sent_back' as const) : ('released' as const),
          score: i % 2 === 0 ? 0 : 1,
          reason: 'r',
          at: i === 60 ? new Date('2026-11-20T10:00:00Z') : new Date('2026-12-06T10:00:00Z'),
        })),
      )

    await ensure()

    const [row] = await getDb().select().from(configurationWatchMonitor)
    expect(row).toMatchObject({
      windowSize: 30,
      breachCount: 20,
      baselineRate: 0.5,
      baselineOutcomes: 60,
    })
    expect(stub.monitors[0].request.rateThreshold).toBe(20 / 30)
  })

  it('computes the same threshold with and without cancelled outcomes in the days before the integration', async () => {
    const baseline = async (cancelled: number) => {
      await getDb().delete(configurationWatchMonitor)
      await getDb().delete(traceOutcome)
      await getDb().delete(configurationWatch)
      await getDb().delete(agentRun)
      await watch()
      await passes(60 + cancelled, new Date('2026-12-05T10:00:00Z'))
      const ids = (await getDb().select({ id: agentRun.id }).from(agentRun))
        .map((r) => r.id)
        .sort((a, b) => a - b)
      await getDb()
        .insert(traceOutcome)
        .values(
          ids.map((runId, i) => ({
            runId,
            outcome:
              i >= 60
                ? ('cancelled' as const)
                : i % 2 === 0
                  ? ('sent_back' as const)
                  : ('released' as const),
            // A cancelled row keeps the placeholder 0 its NOT NULL column holds.
            score: i >= 60 || i % 2 === 0 ? 0 : 1,
            reason: 'r',
            at: new Date('2026-12-06T10:00:00Z'),
          })),
        )
      await ensure()
      const [row] = await getDb().select().from(configurationWatchMonitor)
      return {
        windowSize: row.windowSize,
        breachCount: row.breachCount,
        baselineRate: row.baselineRate,
        baselineOutcomes: row.baselineOutcomes,
      }
    }

    const without = await baseline(0)
    const withCancelled = await baseline(20)
    expect(without).toEqual({
      windowSize: 30,
      breachCount: 20,
      baselineRate: 0.5,
      baselineOutcomes: 60,
    })
    expect(withCancelled).toEqual(without)
  })

  it('creates no monitor for a watch that ended', async () => {
    const id = await watch()
    await getDb()
      .update(configurationWatch)
      .set({ status: 'clear' })
      .where(eq(configurationWatch.id, id))

    expect((await ensure()).created).toEqual([])
    expect(stub.calls).toEqual([])
  })
})

describe('handleMonitorDelivery', () => {
  it('a signed breach opens exactly one revert, and a second delivery opens none', async () => {
    const { monitorId, secret } = await monitored()
    await passes(5, new Date('2026-12-09T10:00:00Z'))
    const after = await passes(17, new Date('2026-12-11T10:00:00Z'))

    const first = await deliver(post(breachBody(monitorId, after), { secret, id: 'msg_1' }))
    const again = await deliver(post(breachBody(monitorId, after), { secret, id: 'msg_2' }))

    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ outcome: 'reverted' })
    expect(await again.json()).toEqual({ outcome: 'watch_closed' })
    const reverts = api.answered('revertPullRequest')
    expect(reverts).toHaveLength(1)
    expect(reverts[0][0]).toBe(12)
    expect(reverts[0][1].title).toContain('LoopTrace outcome monitor breached')
    expect(reverts[0][1].body).toContain(`\`${monitorId}\``)
    expect(reverts[0][1].body).toContain('57% of the last 30 passes')
    expect(reverts[0][1].body).toContain('k = 17 bad passes of n = 30')
    expect(reverts[0][1].body).toContain('p0 = 0.400, from the fallback rate')
    expect(api.answered('commentOnIssue')[0][1]).toContain('k = 17 bad passes of n = 30')
    expect(api.callsTo('mergePullRequest')).toHaveLength(0)
    const [w] = await watches()
    expect(w).toMatchObject({ status: 'reverted', indicator: `looptrace_monitor:${monitorId}` })
    expect((await deliveries()).map((d) => d.outcome).sort()).toEqual(['reverted', 'watch_closed'])
  })

  it('a signed breach of a shared monitor opens the revert of every watch still watching', async () => {
    const { monitorId, secret } = await monitored()
    const second = await watch(SECOND)
    const ended = await watch('merge0003abcdef', 14)
    await ensure()
    await getDb()
      .update(configurationWatch)
      .set({ status: 'clear' })
      .where(eq(configurationWatch.id, ended))
    const after = await passes(17, new Date('2026-12-11T10:00:00Z'))

    const response = await deliver(post(breachBody(monitorId, after), { secret }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ outcome: 'reverted' })
    const reverts = api.answered('revertPullRequest')
    expect(reverts.map((r) => r[0]).sort()).toEqual([12, 13])
    const statuses = Object.fromEntries((await watches()).map((w) => [w.id, w.status]))
    expect(statuses[second]).toBe('reverted')
    expect(statuses[ended]).toBe('clear')
    expect(Object.values(statuses).filter((s) => s === 'reverted')).toHaveLength(2)
    const [d] = await deliveries()
    expect(d).toMatchObject({ outcome: 'reverted', monitorId })
    expect(d.detail).toContain(`watch ${ended}: watch_closed`)
    expect(await deliveries()).toHaveLength(1)
  })

  it('answers a replay of a decided delivery 200 and opens nothing more', async () => {
    const { monitorId, secret } = await monitored()
    const after = await passes(17, new Date('2026-12-11T10:00:00Z'))
    const body = breachBody(monitorId, after)

    await deliver(post(body, { secret, id: 'msg_1' }))
    const replay = await deliver(post(body, { secret, id: 'msg_1' }))

    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual({ outcome: 'replayed' })
    expect(await deliveries()).toHaveLength(1)
    expect(api.answered('revertPullRequest')).toHaveLength(1)
  })

  it('refuses a bad signature, a stale one and an unsigned post, records nothing, and logs the monitor and why', async () => {
    const { monitorId, secret } = await monitored()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const after = await passes(17, new Date('2026-12-11T10:00:00Z'))
    const body = breachBody(monitorId, after)

    const forged = await deliver(
      post(body, { secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64') }),
    )
    const tampered = await deliver(
      post(body, { secret, signature: signMessage(secret, { id: 'msg_1', timestamp: '1', body }) }),
    )
    const stale = await deliver(post(body, { secret, at: new Date(NOW.getTime() - 301_000) }))
    const unsigned = await deliver(post(body, null))

    expect([forged.status, tampered.status, stale.status, unsigned.status]).toEqual([
      401, 401, 401, 400,
    ])
    expect(await stale.json()).toEqual({ outcome: 'stale' })
    const logged = warn.mock.calls.map((c) => JSON.parse(String(c[0])))
    warn.mockRestore()
    expect(logged).toEqual([
      expect.objectContaining({
        event: 'looptrace_delivery_refused',
        monitorId,
        reason: 'bad_signature',
      }),
      expect.objectContaining({
        event: 'looptrace_delivery_refused',
        monitorId,
        reason: 'bad_signature',
      }),
      expect.objectContaining({ event: 'looptrace_delivery_refused', monitorId, reason: 'stale' }),
    ])
    expect(JSON.stringify(logged)).not.toContain(secret.slice(6))
    expect(await deliveries()).toEqual([])
    expect(api.callsTo('revertPullRequest')).toHaveLength(0)
    expect((await watches())[0].status).toBe('watching')
  })

  it('answers 2xx and does nothing for a monitor the factory does not know', async () => {
    await monitored()
    const response = await deliver(
      post(breachBody('mon_other', []), {
        secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64'),
      }),
    )

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ outcome: 'unknown_monitor' })
    expect(await deliveries()).toEqual([])
  })

  it('opens no revert for a breach of a watch that already ended', async () => {
    const { monitorId, secret } = await monitored()
    const after = await passes(17, new Date('2026-12-11T10:00:00Z'))
    await getDb().update(configurationWatch).set({ status: 'clear' })

    const response = await deliver(post(breachBody(monitorId, after), { secret }))

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ outcome: 'watch_closed' })
    expect(api.callsTo('revertPullRequest')).toHaveLength(0)
    expect((await deliveries()).map((d) => d.outcome)).toEqual(['watch_closed'])
  })

  it('records a breach the passes before the integration made, and opens nothing', async () => {
    const { monitorId, secret } = await monitored()
    const before = await passes(10, new Date('2026-12-09T10:00:00Z'))
    const after = await passes(16, new Date('2026-12-11T10:00:00Z'))

    const response = await deliver(post(breachBody(monitorId, [...before, ...after]), { secret }))

    expect(await response.json()).toEqual({ outcome: 'before_integration' })
    expect(api.callsTo('revertPullRequest')).toHaveLength(0)
    expect((await watches())[0].status).toBe('watching')
    expect((await deliveries())[0]).toMatchObject({ outcome: 'before_integration', monitorId })
  })
})

describe('sweepWatchMonitors', () => {
  const client = () => looptraceMonitors(STUB_BASE, ENV, stub.fetch)
  const sweep = () =>
    sweepWatchMonitors({
      db: getDb(),
      looptrace: client(),
      github,
      api,
      issues: { ensureLabel: async () => {}, addLabels: async () => {} },
      now: () => NOW,
    })
  const monitorRows = () => getDb().select().from(configurationWatchMonitor)

  it('a watch that ends deletes its monitor, and GET /v1/lens/monitors no longer lists it', async () => {
    const { monitorId } = await monitored()
    await getDb().update(configurationWatch).set({ status: 'clear' })

    const result = await sweep()
    const deletes = () => stub.calls.filter((c) => c.method === 'DELETE')

    const [w] = await watches()
    expect(result.deleted).toEqual([{ watchId: w.id, monitorId }])
    expect(deletes().map((c) => c.path)).toEqual([`/monitors/${monitorId}`])
    // The delete goes with the delete-only key, every other call with the main one (#1925).
    expect(deletes().map((c) => c.authorization)).toEqual([`Bearer ${KEYS.delete}`])
    expect(
      stub.calls
        .filter((c) => c.method !== 'DELETE')
        .every((c) => c.authorization === `Bearer ${KEYS.main}`),
    ).toBe(true)
    expect(await client().listMonitors()).toEqual([])
    expect((await monitorRows())[0]).toMatchObject({ monitorId: null, error: null })

    await sweep()
    expect(deletes()).toHaveLength(1)
  })

  it('keeps a shared monitor while a watch still watches, and deletes it once every watch ended', async () => {
    const { monitorId } = await monitored()
    const first = (await watches())[0].id
    const other = await watch(SECOND)
    await ensure()
    await getDb()
      .update(configurationWatch)
      .set({ status: 'clear' })
      .where(eq(configurationWatch.id, first))
    const deletes = () => stub.calls.filter((c) => c.method === 'DELETE')

    const kept = await sweep()

    expect(kept.deleted).toEqual([])
    expect(deletes()).toEqual([])
    expect(await client().listMonitors()).toEqual([monitorId])
    let rows = await monitorRows()
    expect(rows.find((r) => r.watchId === first)?.monitorId).toBeNull()
    expect(rows.find((r) => r.watchId === other)?.monitorId).toBe(monitorId)

    await getDb()
      .update(configurationWatch)
      .set({ status: 'clear' })
      .where(eq(configurationWatch.id, other))
    const gone = await sweep()

    expect(gone.deleted).toEqual([{ watchId: other, monitorId }])
    expect(deletes().map((c) => c.path)).toEqual([`/monitors/${monitorId}`])
    expect(await client().listMonitors()).toEqual([])
    rows = await monitorRows()
    expect(rows.every((r) => r.monitorId === null)).toBe(true)
  })

  it('reads a shared monitor once and opens the revert of each watch it breaches', async () => {
    const { monitorId } = await monitored()
    await watch(SECOND)
    await ensure()
    const after = await passes(17, new Date('2026-12-11T10:00:00Z'))
    stub.breaches.set(monitorId, after)

    const result = await sweep()

    expect(result.reverted.map((r) => r.monitorId)).toEqual([monitorId, monitorId])
    expect(
      stub.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/breaches')),
    ).toHaveLength(1)
    expect(
      api
        .answered('revertPullRequest')
        .map((r) => r[0])
        .sort(),
    ).toEqual([12, 13])
    expect(stub.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1)
  })

  it('keeps a refused delete as the error and deletes on a later pass', async () => {
    const { monitorId } = await monitored()
    await getDb().update(configurationWatch).set({ status: 'reverted' })
    stub.refuse.push({ method: 'DELETE', path: /^\/monitors\//, status: 403 })

    const refused = await sweep()

    expect(refused.deleted).toEqual([])
    expect(refused.errors[0]).toMatchObject({ monitorId })
    expect(refused.errors[0].error).toContain('403')
    expect((await monitorRows())[0]).toMatchObject({ monitorId })
    expect((await monitorRows())[0].error).toContain('403')

    stub.refuse.length = 0
    expect((await sweep()).deleted).toEqual([expect.objectContaining({ monitorId })])
    expect(await client().listMonitors()).toEqual([])
  })

  it('with the webhook never delivered, a breach LoopTrace lists opens the revert, and a second pass opens nothing', async () => {
    const { monitorId } = await monitored()
    await passes(5, new Date('2026-12-09T10:00:00Z'))
    const after = await passes(17, new Date('2026-12-11T10:00:00Z'))
    stub.breaches.set(monitorId, after)

    const first = await sweep()
    const second = await sweep()

    const [w] = await watches()
    expect(first.reverted).toEqual([{ watchId: w.id, monitorId }])
    expect(second.reverted).toEqual([])
    const reverts = api.answered('revertPullRequest')
    expect(reverts).toHaveLength(1)
    expect(reverts[0][0]).toBe(12)
    expect(reverts[0][1].body).toContain(`\`${monitorId}\``)
    expect(reverts[0][1].body).toContain('57% of the last 30 passes')
    expect(reverts[0][1].body).toContain('webhook for it never arrived')
    expect(api.callsTo('mergePullRequest')).toHaveLength(0)
    expect(w).toMatchObject({ status: 'reverted', indicator: `looptrace_monitor:${monitorId}` })
    expect(await deliveries()).toEqual([])
    // The reverted watch's monitor goes in the same pass.
    expect(first.deleted).toEqual([{ watchId: w.id, monitorId }])
    expect(await client().listMonitors()).toEqual([])
  })

  it('opens nothing for breaches the passes before the integration made, nor for a read LoopTrace refuses', async () => {
    const { monitorId } = await monitored()
    const before = await passes(10, new Date('2026-12-09T10:00:00Z'))
    const after = await passes(16, new Date('2026-12-11T10:00:00Z'))
    stub.breaches.set(monitorId, [...before, ...after])

    expect(await sweep()).toEqual({ reverted: [], deleted: [], errors: [] })

    stub.refuse.push({ method: 'GET', path: /\/breaches$/, status: 503 })
    const refused = await sweep()

    expect(refused.errors).toEqual([expect.objectContaining({ monitorId })])
    expect(refused.errors[0].error).toContain('503')
    expect(api.callsTo('revertPullRequest')).toHaveLength(0)
    expect((await watches())[0].status).toBe('watching')
  })
})
