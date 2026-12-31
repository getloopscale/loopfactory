import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { CHECKS_FEEDBACK_OPENING } from '../factory/ci-wait'
import {
  agentRun,
  configurationWatch,
  delivery,
  ingress,
  releaseCheckFinding,
  releaseCheckRound,
  stageEvent,
  task,
  traceOutcome,
  watch,
} from '../db/schema'
import { settleOutcome, settleOutcomes } from './outcome-store'
import { spanIdOf, traceIdOf } from './spans'
import { tagRevertedConfigurations } from './tags-store'
import { documented } from '../../test/looptrace-stub'

type Queued = {
  name: string
  input: { runId: number; outcome?: string; tags?: string[] }
  idempotencyKey: string
}
const queued: Queued[] = []
const enqueueInTransaction = vi.fn(async (_client: unknown, job: Queued) => {
  queued.push(job)
  return { jobId: String(queued.length) }
})
vi.mock('../factory/job-backend', () => ({ jobBackend: () => ({ enqueueInTransaction }) }))

let server: Server
let received: string[]
// The tags posted, one per call as LoopTrace takes them, as `<trace id>: <tag>`.
let tagged: string[]
let base: string

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

beforeEach(async () => {
  queued.length = 0
  enqueueInTransaction.mockClear()
  received = []
  tagged = []
  await getPool().query(
    'truncate table trace_sent, configuration_watch, trace_outcome, release_check_finding, release_check_round, delivery, watch, stage_event, agent_event, agent_run, task, ingress restart identity cascade',
  )
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const tags = /\/v1\/lens\/traces\/([0-9a-f]+)\/tags$/.exec(req.url ?? '')
      if (req.method === 'POST' && tags) {
        // LoopTrace answers 400 to a body that is not its `TraceTagBody`.
        try {
          const sent = documented('TraceTagBody', JSON.parse(body)) as { tag: string }
          tagged.push(`${tags[1]}: ${sent.tag}`)
        } catch {
          res.statusCode = 400
          res.end('{"code":"INVALID_BODY","message":"tag is required (1-64 chars after trim)"}')
          return
        }
      } else received.push(body)
      res.statusCode = 200
      res.end('{}')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/lens`
  process.env.FACTORY_TRACE_BASE_URL = base
})

afterEach(async () => {
  delete process.env.FACTORY_TRACE_BASE_URL
  await new Promise((ok) => server.close(ok))
})

const minute = (m: number) => new Date(Date.UTC(2026, 11, 28, 9, m))

async function aTask(issueNumber = 1663) {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `d-outcome-${issueNumber}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [row] = await getDb()
    .insert(task)
    .values({
      ingressId: i!.id,
      repository: 'o/outcome',
      issueNumber,
      issueTitle: 't',
      issueBody: '',
    } as never)
    .returning()
  return row!
}

async function aPass(taskId: number, role: 'builder' | 'reviewer', at: Date) {
  const [row] = await getDb()
    .insert(agentRun)
    .values({ taskId, role, harness: 'claude', attempt: 1, durationMs: 10, ok: true, at })
    .returning({ id: agentRun.id })
  return row!.id
}

const stage = (
  taskId: number,
  s: 'intake' | 'released' | 'handoff' | 'cancelled',
  at: Date,
  detail?: unknown,
) =>
  getDb()
    .insert(stageEvent)
    .values({ taskId, stage: s, detail: detail ?? null, at })

// The jobs as the queue runs them, handed to the `export-trace` handler.
const runQueued = async () => {
  const job = (await import('../jobs/export-trace')).default
  for (const q of queued) {
    await job.handler({
      input: q.input as never,
      inputs: [q.input as never],
      traceId: 't',
      attempt: 1,
      signal: new AbortController().signal,
      jobId: 'test-job',
      extendLease: async () => {},
      queue: undefined as never,
    })
  }
}

type Span = {
  traceId: string
  spanId: string
  parentSpanId: string
  attributes: { key: string; value: Record<string, unknown> }[]
}
const sentSpans = () =>
  received.flatMap((body) =>
    (
      JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }
    ).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
  )
const attr = (span: Span, key: string) =>
  Object.values(span.attributes.find((a) => a.key === key)?.value ?? {})[0]

describe('task outcome to Looptrace', () => {
  it('a released task with one review round queues one outcome export per pass, scored 1', async () => {
    const t = await aTask()
    const builder = await aPass(t.id, 'builder', minute(1))
    const reviewer = await aPass(t.id, 'reviewer', minute(2))
    await stage(t.id, 'intake', minute(0))
    await stage(t.id, 'released', minute(5), { mergeSha: 'abc' })

    const result = await settleOutcomes(getDb(), minute(10))
    expect(result).toEqual({ outcomes: 1, queued: 2 })
    expect(queued.map((q) => q.input)).toEqual([
      { runId: builder, outcome: 'released' },
      { runId: reviewer, outcome: 'released' },
    ])
    expect(queued.map((q) => q.name)).toEqual(['export-trace', 'export-trace'])

    await runQueued()
    const spans = sentSpans()
    expect(spans).toHaveLength(2)
    for (const [i, runId] of [builder, reviewer].entries()) {
      const span = spans[i]!
      expect(span.traceId).toBe(traceIdOf(runId))
      expect(span.parentSpanId).toBe(spanIdOf(runId, 'root'))
      expect(span.spanId).not.toBe(spanIdOf(runId, 'root'))
      expect(attr(span, 'eval.outcome.label')).toBe('released')
      expect(attr(span, 'eval.outcome.score')).toBe(1)
      expect(attr(span, 'eval.outcome.explanation')).toBe('released with no send-back')
    }
  })

  it('a sent back task is labelled sent_back with score 0', async () => {
    const t = await aTask()
    const builder = await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'intake', minute(3), { decision: 'request_changes', note: 'wrong file' })
    // A pass after the send-back is not the one that was sent back.
    await aPass(t.id, 'builder', minute(4))

    await settleOutcomes(getDb(), minute(10))
    expect(queued.map((q) => q.input)).toEqual([{ runId: builder, outcome: 'sent_back' }])
    await runQueued()
    const [span] = sentSpans()
    expect(span!.traceId).toBe(traceIdOf(builder))
    expect(attr(span!, 'eval.outcome.label')).toBe('sent_back')
    expect(attr(span!, 'eval.outcome.score')).toBe(0)
    expect(attr(span!, 'eval.outcome.explanation')).toBe('sent back: wrong file')
  })

  it('settling the same outcome twice queues nothing the second time', async () => {
    const t = await aTask()
    await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'released', minute(5))
    expect((await settleOutcomes(getDb(), minute(10))).queued).toBe(1)
    expect(await settleOutcomes(getDb(), minute(11))).toEqual({ outcomes: 1, queued: 0 })
    const settled = {
      taskId: t.id,
      label: 'released' as const,
      score: 1,
      reason: 'r',
      at: minute(5),
    }
    expect(await settleOutcome(settled)).toEqual([])
    expect(queued).toHaveLength(1)
  })

  it('claims and queues nothing without a trace endpoint', async () => {
    delete process.env.FACTORY_TRACE_BASE_URL
    const t = await aTask()
    await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'released', minute(5))
    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 0, queued: 0 })
    expect(queued).toEqual([])
    expect((await getPool().query('select * from trace_outcome')).rows).toEqual([])
  })

  it('a reverted merge queues one reverted outcome for the last builder pass, once', async () => {
    const t = await aTask()
    await aPass(t.id, 'builder', minute(1))
    const last = await aPass(t.id, 'builder', minute(2))
    await aPass(t.id, 'reviewer', minute(3))
    await revert(t.id, minute(8))

    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 1, queued: 1 })
    expect(queued.map((q) => q.input)).toEqual([{ runId: last, outcome: 'reverted' }])
    expect(await settleOutcomes(getDb(), minute(11))).toEqual({ outcomes: 1, queued: 0 })
    expect(queued).toHaveLength(1)

    await runQueued()
    const [span] = sentSpans()
    expect(span!.traceId).toBe(traceIdOf(last))
    expect(attr(span!, 'eval.outcome.label')).toBe('reverted')
    expect(attr(span!, 'eval.outcome.score')).toBe(0)
    expect(attr(span!, 'eval.outcome.explanation')).toBe(
      'merge abcdef1 (pull request #7) reverted by https://github.com/o/outcome/pull/8',
    )
    expect(tagged).toEqual([`${traceIdOf(last)}: outcome:reverted`, `${traceIdOf(last)}: reverted`])
  })

  it('a released task that is later reverted gets both outcomes on the same pass trace', async () => {
    const t = await aTask()
    const builder = await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'released', minute(5))
    expect((await settleOutcomes(getDb(), minute(6))).queued).toBe(1)
    await revert(t.id, minute(8))

    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 2, queued: 1 })
    expect(queued.map((q) => q.input)).toEqual([
      { runId: builder, outcome: 'released' },
      { runId: builder, outcome: 'reverted' },
    ])
    const rows = await getPool().query('select run_id, outcome from trace_outcome order by outcome')
    expect(rows.rows).toEqual([
      { run_id: builder, outcome: 'released' },
      { run_id: builder, outcome: 'reverted' },
    ])
    await runQueued()
    const spans = sentSpans()
    expect(spans.map((s) => s.traceId)).toEqual([traceIdOf(builder), traceIdOf(builder)])
    expect(spans.map((s) => attr(s, 'eval.outcome.label'))).toEqual(['released', 'reverted'])
  })

  it('a send-back for a failed required check gets one ci_red outcome', async () => {
    const t = await aTask()
    const builder = await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'intake', minute(3), {
      decision: 'request_changes',
      automatic: true,
      note: `${CHECKS_FEEDBACK_OPENING}abc1234, so the pull request was not merged. Fix what they report:\n- test: https://ci/1`,
    })

    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 2, queued: 2 })
    expect(queued.map((q) => q.input)).toEqual([
      { runId: builder, outcome: 'sent_back' },
      { runId: builder, outcome: 'ci_red' },
    ])
    expect((await settleOutcomes(getDb(), minute(11))).queued).toBe(0)
    await runQueued()
    const span = sentSpans().find((s) => attr(s, 'eval.outcome.label') === 'ci_red')!
    expect(attr(span, 'eval.outcome.score')).toBe(0)
    expect(attr(span, 'eval.outcome.explanation')).toBe('required check failed: test')
  })

  it('a reproduced finding on a release of only that task gets one release_check_found outcome', async () => {
    const t = await aTask()
    const builder = await aPass(t.id, 'builder', minute(1))
    await release(t.id, 'v1.0.0', minute(5))
    await finding('v1.0.0', minute(8))

    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 1, queued: 1 })
    expect(queued.map((q) => q.input)).toEqual([{ runId: builder, outcome: 'release_check_found' }])
    expect((await settleOutcomes(getDb(), minute(11))).queued).toBe(0)
    await runQueued()
    const [span] = sentSpans()
    expect(attr(span!, 'eval.outcome.score')).toBe(0)
    expect(attr(span!, 'eval.outcome.explanation')).toBe(
      'release check finding #1 on v1.0.0: the page is blank',
    )
  })

  it('a reproduced finding on a release of several tasks gets none', async () => {
    const one = await aTask(1)
    const two = await aTask(2)
    await aPass(one.id, 'builder', minute(1))
    await aPass(two.id, 'builder', minute(2))
    await release(one.id, 'v1.0.0', minute(5))
    await release(two.id, 'v1.0.0', minute(5))
    await finding('v1.0.0', minute(8))

    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 0, queued: 0 })
    expect(queued).toEqual([])
  })

  it("a cancelled task's passes with no other outcome get one cancelled outcome, and a pass already sent back does not", async () => {
    const t = await aTask()
    const sentBack = await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'intake', minute(2), { decision: 'request_changes', note: 'wrong file' })
    const builder = await aPass(t.id, 'builder', minute(3))
    await stage(t.id, 'cancelled', minute(4), { reason: 'the issue was closed', by: 'owner' })
    await getDb().update(task).set({ stage: 'cancelled' }).where(eq(task.id, t.id))

    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 2, queued: 2 })
    expect(queued.map((q) => q.input)).toEqual([
      { runId: sentBack, outcome: 'sent_back' },
      { runId: builder, outcome: 'cancelled' },
    ])
    expect(await settleOutcomes(getDb(), minute(11))).toEqual({ outcomes: 2, queued: 0 })

    await runQueued()
    const span = sentSpans().find((s) => s.traceId === traceIdOf(builder))!
    expect(attr(span, 'eval.outcome.label')).toBe('cancelled')
    expect(attr(span, 'eval.outcome.explanation')).toBe('cancelled: the issue was closed')
    expect(span.attributes.map((a) => a.key)).not.toContain('eval.outcome.score')
  })

  it('a task that started over claims nothing cancelled, and its release scores its passes as before', async () => {
    const t = await aTask()
    const builder = await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'cancelled', minute(2), { reason: 'closed' })
    await stage(t.id, 'intake', minute(3), { reason: 'the factory label was added again' })
    // The stage the task is in now: a cancelled outcome settled anyway claims nothing.
    await getDb().update(task).set({ stage: 'intake' }).where(eq(task.id, t.id))
    expect(
      await settleOutcome({
        taskId: t.id,
        label: 'cancelled',
        score: null,
        reason: 'cancelled: closed',
        at: minute(2),
      }),
    ).toEqual([])
    await stage(t.id, 'released', minute(5))

    await settleOutcomes(getDb(), minute(10))
    expect(queued.map((q) => q.input)).toEqual([{ runId: builder, outcome: 'released' }])
    const rows = await getDb().select().from(traceOutcome)
    expect(rows.map((r) => [r.outcome, r.score])).toEqual([['released', 1]])
  })

  it('settling an outcome queues one export that tags the pass with the outcome and its configuration', async () => {
    const t = await aTask()
    await configWatch(t.id, 'cafe0001234567', minute(0))
    const builder = await aPass(t.id, 'builder', minute(1))
    await stage(t.id, 'released', minute(5))

    expect(await settleOutcomes(getDb(), minute(10))).toEqual({ outcomes: 1, queued: 1 })
    expect(queued.map((q) => q.input)).toEqual([{ runId: builder, outcome: 'released' }])

    await runQueued()
    expect(sentSpans()).toHaveLength(1)
    expect(tagged).toEqual([
      `${traceIdOf(builder)}: outcome:released`,
      `${traceIdOf(builder)}: config:cafe000`,
    ])
  })

  it('a configuration revert tags every pass that ran under the reverted configuration, once', async () => {
    const own = await aTask(1891)
    const merged = await aPass(own.id, 'builder', minute(1))
    const other = await aTask(1892)
    const before = await aPass(other.id, 'builder', minute(2))
    await configWatch(own.id, 'beef0001234567', minute(3), {
      status: 'reverted',
      revertUrl: 'https://github.com/o/outcome/pull/9',
      endedAt: minute(8),
    })
    const under = [
      await aPass(other.id, 'builder', minute(4)),
      await aPass(other.id, 'reviewer', minute(5)),
    ]
    const after = await aPass(other.id, 'builder', minute(9))

    const queuedRuns = await tagRevertedConfigurations(getDb(), minute(10))
    expect(queuedRuns).toEqual([merged, ...under])
    expect(queuedRuns).not.toContain(before)
    expect(queuedRuns).not.toContain(after)
    expect(queued.map((q) => q.input)).toEqual(
      [merged, ...under].map((runId) => ({ runId, tags: ['reverted'] })),
    )
    expect(await tagRevertedConfigurations(getDb(), minute(11))).toEqual([])

    await runQueued()
    expect(tagged).toEqual([merged, ...under].map((id) => `${traceIdOf(id)}: reverted`))
  })

  it('a configuration watch that is clear, or whose revert was not opened, tags nothing', async () => {
    const own = await aTask(1891)
    await configWatch(own.id, 'beef0001234567', minute(1), { status: 'clear', endedAt: minute(8) })
    await configWatch(own.id, 'beef0001234568', minute(2), {
      status: 'reverted',
      endedAt: minute(8),
    })
    await aPass(own.id, 'builder', minute(4))
    expect(await tagRevertedConfigurations(getDb(), minute(10))).toEqual([])
  })
})

const configWatch = (
  taskId: number,
  sha: string,
  integratedAt: Date,
  end: { status: 'reverted' | 'clear'; revertUrl?: string; endedAt: Date } | undefined = undefined,
) =>
  getDb()
    .insert(configurationWatch)
    .values({
      taskId,
      repository: 'getloopscale/loopfactory',
      issueNumber: 1891,
      sha,
      pullRequestNumber: 9,
      integratedAt,
      startedAt: integratedAt,
      ...(end ?? {}),
    })

const revert = (taskId: number, at: Date) =>
  getDb()
    .insert(watch)
    .values({
      taskId,
      repository: 'o/outcome',
      sha: 'abcdef1234567',
      pullRequestNumber: 7,
      status: 'red',
      revertUrl: 'https://github.com/o/outcome/pull/8',
      startedAt: minute(6),
      endedAt: at,
    })

const release = (taskId: number, tag: string, at: Date) =>
  getDb()
    .insert(delivery)
    .values({
      taskId,
      kind: 'release',
      tag,
      url: `https://r/${tag}`,
      sha: `sha-${tag}`,
      actor: 'factory',
      at,
    })

async function finding(tag: string, at: Date) {
  const [round] = await getDb()
    .insert(releaseCheckRound)
    .values({
      repository: 'o/outcome',
      tag,
      sha: `sha-${tag}`,
      mode: 'auto',
      state: 'found',
      startedAt: at,
    })
    .returning({ id: releaseCheckRound.id })
  await getDb().insert(releaseCheckFinding).values({
    roundId: round!.id,
    source: 'release',
    title: 'the page is blank',
    severity: 'high',
    steps: 's',
    expected: 'e',
    actual: 'a',
    state: 'reproduced',
    signature: 'sig',
    createdAt: at,
    updatedAt: at,
  })
}
