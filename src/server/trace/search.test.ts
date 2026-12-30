import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  fetchTrace,
  searchHistory,
  searchPasses,
  SEARCH_LIMIT,
  sessionLink,
  spanQuery,
  TraceUnavailable,
  type LookupTasks,
  type TaskFacts,
} from './search'
import { passSpanName, traceIdOf } from './spans'

let server: Server
let urls: string[]
let authorizations: (string | undefined)[]
let reply: { status: number; body: unknown }
/** When set, answers in place of `reply.body` from the request's URL. */
let answer: ((url: URL) => unknown) | undefined
let env: Record<string, string>

beforeEach(async () => {
  urls = []
  authorizations = []
  reply = { status: 200, body: { traces: [] } }
  answer = undefined
  server = createServer((req, res) => {
    urls.push(req.url ?? '')
    authorizations.push(req.headers.authorization)
    res.statusCode = reply.status
    res.end(JSON.stringify(answer ? answer(new URL(req.url ?? '', 'http://x')) : reply.body))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRACE_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/lens`,
    FACTORY_TRACE_TOKEN: 'loopscale_live_test',
  }
})
afterEach(() => new Promise((ok) => server.close(ok)))

const facts = (taskId: number, repository: string): TaskFacts => ({
  taskId,
  issueNumber: taskId + 100,
  displayIdentifier: null,
  title: `Task ${taskId}`,
  repository,
  runs: [
    { id: taskId * 10, role: 'builder', attempt: 1, costUsd: 0.1, at: '2026-01-01T00:00:00Z' },
  ],
})
const lookup: LookupTasks = async () =>
  new Map([
    [1, facts(1, 'o/a')],
    [2, facts(2, 'o/b')],
  ])
const trace = (session: string, run = 10) => ({
  traceId: traceIdOf(run),
  sessionId: session,
  inputPreview: 'in',
  outputPreview: 'out',
})

describe('sessionLink', () => {
  it("links the console page of the task's session when the UI address is set", () => {
    expect(sessionLink(7, { FACTORY_TRACE_UI_URL: 'http://lt//' })).toBe(
      'http://lt/observability/sessions?session=task%3A7',
    )
  })

  it('is null with no UI address, or a blank one', () => {
    expect(sessionLink(7, {})).toBeNull()
    expect(sessionLink(7, { FACTORY_TRACE_UI_URL: '  ' })).toBeNull()
  })
})

describe('searchHistory', () => {
  it('is off with no endpoint, and asks nothing', async () => {
    expect(await searchHistory({ q: 'ab', page: 1 }, lookup, {})).toEqual({
      enabled: false,
      variable: 'FACTORY_TRACE_BASE_URL',
    })
    expect(urls).toEqual([])
  })

  it("keeps Looptrace's order, drops a session with no task and forwards only its fields", async () => {
    reply.body = { traces: [trace('task:2', 20), trace('task:99'), trace('task:1', 10)] }
    const report = await searchHistory(
      { q: 'needle', page: 2, from: '2026-01-01T00:00:00Z' },
      lookup,
      env,
    )
    expect(report).toMatchObject({ enabled: true, page: 2, hasMore: false })
    if (!report.enabled) throw new Error('off')
    expect(report.results.map((r) => r.taskId)).toEqual([2, 1])
    expect(report.results[0]).toMatchObject({
      runId: 20,
      role: 'builder',
      attempt: 1,
      traceUrl: null,
    })
    expect(new URL(urls[0]!, 'http://x').pathname).toBe('/v1/lens/traces')
    expect(authorizations).toEqual(['Bearer loopscale_live_test'])
    expect([...new URL(urls[0]!, 'http://x').searchParams.keys()].sort()).toEqual([
      'from',
      'limit',
      'offset',
      'q',
    ])
  })

  it('filters by repository and links the console page of the trace when the UI address is set', async () => {
    reply.body = { traces: [trace('task:1', 10), trace('task:2', 20)] }
    const report = await searchHistory({ q: 'ab', page: 1, repository: 'o/b' }, lookup, {
      ...env,
      FACTORY_TRACE_UI_URL: 'http://lt/',
    })
    if (!report.enabled) throw new Error('off')
    expect(report.results.map((r) => r.repository)).toEqual(['o/b'])
    expect(report.results[0]!.traceUrl).toBe(
      `http://lt/observability/traces?trace=${traceIdOf(20)}`,
    )
  })

  it('asks Looptrace for the repository and role as span_query, and for neither without filters', () => {
    expect(spanQuery({ repository: 'o/a', role: 'builder' })).toBe(
      'attr:factory.repository=o/a name:"builder pass"',
    )
    expect(spanQuery({ repository: 'o/a' })).toBe('attr:factory.repository=o/a')
    expect(spanQuery({ role: 'reviewer' })).toBe('name:"reviewer pass"')
    expect(spanQuery({})).toBe('')
  })

  it('pages over the matching traces only: 50 of 200 come back as full pages of 20', async () => {
    // 200 passes: even ones in o/a, odd in o/b; builder and reviewer by pairs. 50 are o/a builder passes.
    const passes = Array.from({ length: 200 }, (_, i) => ({
      taskId: i + 1,
      repository: i % 2 === 0 ? 'o/a' : 'o/b',
      role: i % 4 < 2 ? 'builder' : 'reviewer',
    }))
    const tasks: LookupTasks = async (ids) =>
      new Map(
        passes
          .filter((p) => ids.includes(p.taskId))
          .map((p) => [
            p.taskId,
            {
              ...facts(p.taskId, p.repository),
              runs: [
                {
                  id: p.taskId * 10,
                  role: p.role,
                  attempt: 1,
                  costUsd: null,
                  at: '2026-01-01T00:00:00Z',
                },
              ],
            },
          ]),
      )
    // A fake Looptrace that filters on span_query, then pages.
    answer = (url) => {
      const query = url.searchParams.get('span_query') ?? ''
      const repository = /attr:factory\.repository=(\S+)/.exec(query)?.[1]
      const name = /name:"([^"]+)"/.exec(query)?.[1]
      const offset = Number(url.searchParams.get('offset'))
      const limit = Number(url.searchParams.get('limit'))
      return {
        traces: passes
          .filter((p) => !repository || p.repository === repository)
          .filter((p) => !name || passSpanName(p.role) === name)
          .slice(offset, offset + limit)
          .map((p) => trace(`task:${p.taskId}`, p.taskId * 10)),
      }
    }
    const seen = new Set<number>()
    for (const page of [1, 2]) {
      const report = await searchHistory(
        { q: 'ab', page, repository: 'o/a', role: 'builder' },
        tasks,
        env,
      )
      if (!report.enabled) throw new Error('off')
      expect(report.hasMore).toBe(true)
      expect(report.results).toHaveLength(20)
      for (const r of report.results) {
        expect(r).toMatchObject({ repository: 'o/a', role: 'builder' })
        seen.add(r.taskId)
      }
    }
    expect(seen.size).toBe(40)
    expect(new URL(urls[0]!, 'http://x').searchParams.get('span_query')).toBe(
      'attr:factory.repository=o/a name:"builder pass"',
    )
  })

  it('reads the answer of GET /v1/traces as trace-list.ts gives it at loop-trace f83fa740', async () => {
    reply.body = {
      traces: [
        {
          traceId: traceIdOf(10),
          sessionId: 'task:1',
          name: 'builder pass',
          startTimeUnixNano: '1798452000123000000',
          endTimeUnixNano: '1798452060123000000',
          durationMs: 60000,
          costUsd: 0.42,
          inputPreview: 'o/a#101: Task 1',
          outputPreview: 'Done.',
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    }
    const report = await searchHistory({ q: 'ab', page: 1 }, lookup, env)
    if (!report.enabled) throw new Error('off')
    expect(report.results).toEqual([
      expect.objectContaining({
        taskId: 1,
        runId: 10,
        at: '2026-12-28T10:00:00.123Z',
        costUsd: 0.42,
        inputPreview: 'o/a#101: Task 1',
        outputPreview: 'Done.',
      }),
    ])
  })

  it('falls back to the pass time when the trace has no start time', async () => {
    reply.body = { traces: [trace('task:1', 10)] }
    const report = await searchHistory({ q: 'ab', page: 1 }, lookup, env)
    if (!report.enabled) throw new Error('off')
    expect(report.results[0]!.at).toBe('2026-01-01T00:00:00Z')
  })

  it('rejects the old snake_case answer', async () => {
    reply.body = { traces: [{ trace_id: traceIdOf(10), session_id: 'task:1' }] }
    await expect(searchHistory({ q: 'ab', page: 1 }, lookup, env)).rejects.toBeInstanceOf(
      TraceUnavailable,
    )
  })

  it('rejects an answer that does not match, whole', async () => {
    reply.body = { traces: [trace('task:1'), { nope: true }] }
    await expect(searchHistory({ q: 'ab', page: 1 }, lookup, env)).rejects.toBeInstanceOf(
      TraceUnavailable,
    )
  })

  it('rejects a refusal', async () => {
    reply = { status: 500, body: {} }
    await expect(searchHistory({ q: 'ab', page: 1 }, lookup, env)).rejects.toBeInstanceOf(
      TraceUnavailable,
    )
  })

  it('gives an assistant at most 10 passes when Looptrace lists 50', async () => {
    const many: LookupTasks = async () => new Map([[1, facts(1, 'o/a')]])
    reply.body = { traces: Array.from({ length: 50 }, () => trace('task:1', 10)) }
    const report = await searchPasses({ q: 'ab' }, many, env)
    expect(report.enabled && report.results).toHaveLength(SEARCH_LIMIT)
  })

  it('fetchTrace is undefined on 404 and with no base', async () => {
    reply = { status: 404, body: {} }
    expect(await fetchTrace('abc', env)).toBeUndefined()
    expect(await fetchTrace('abc', {})).toBeUndefined()
  })

  it('fetchTrace reads the span tree of GET /v1/lens/traces/:id with the key', async () => {
    const tree = { spanId: 'r', traceId: 'abc', name: 'builder pass', children: [] }
    reply = { status: 200, body: tree }
    // Only the fields the contract declares are kept.
    expect(await fetchTrace('abc', env)).toEqual({ name: 'builder pass', children: [] })
    expect(urls).toEqual(['/v1/lens/traces/abc'])
    expect(authorizations).toEqual(['Bearer loopscale_live_test'])
  })

  it('fetchTrace refuses an answer that is not a span tree', async () => {
    reply = { status: 200, body: { resourceSpans: [] } }
    await expect(fetchTrace('abc', env)).rejects.toBeInstanceOf(TraceUnavailable)
  })
})
