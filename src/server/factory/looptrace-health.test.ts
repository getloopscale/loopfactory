import { afterEach, expect, it, vi } from 'vitest'

import { loopTraceItem, readOf } from './doctor'
import { cachedLoopTrace, readLoopTrace } from './looptrace-health'
import { RECORDED_LOOPTRACE } from '../trace/contract'

const BASE = 'https://console.example.com/v1/lens'
const env = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: 'loopscale_live_x' }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A Console that answers the version and readiness routes, recording what it was asked. */
function console_(version: unknown, readyStatus = 200) {
  return vi.fn(async (url: string | URL | Request) =>
    String(url).endsWith('/version') ? json(version) : json({ status: 'x' }, readyStatus),
  )
}

/** `/v1/version` as LoopTrace answers it (`VersionResponse` in the recorded document). */
const answer = {
  name: 'looptrace',
  version: 'develop-8f25e8c',
  git_sha: '8f25e8c5e364',
  built_at: '2026-12-28T10:00:00Z',
  node: 'v22.24.0',
}

afterEach(() => vi.useRealTimers())

it('reads nothing when tracing is off', async () => {
  const request = vi.fn()
  expect(await readLoopTrace({}, request as never)).toEqual(readOf(undefined))
  expect(request).not.toHaveBeenCalled()
})

it('asks the Console for the version and readiness with its key', async () => {
  const request = console_(answer)
  const facts = await readLoopTrace(env, request as never)
  expect(facts).toEqual(
    readOf({
      name: 'looptrace',
      version: 'develop-8f25e8c',
      gitSha: '8f25e8c5e364',
      buildTime: '2026-12-28T10:00:00Z',
      ready: true,
      recorded: RECORDED_LOOPTRACE,
    }),
  )
  expect(request.mock.calls.map(([url]) => String(url)).sort()).toEqual([
    `${BASE}/health/ready`,
    `${BASE}/version`,
  ])
  for (const [, init] of request.mock.calls as unknown as [string, RequestInit][]) {
    expect(init.headers).toEqual({ authorization: 'Bearer loopscale_live_x' })
  }
  expect(loopTraceItem(facts).status).toBe('ok')
})

it('says LoopTrace is not ready when readiness answers 503', async () => {
  const facts = await readLoopTrace(env, console_(answer, 503) as never)
  expect(facts.read && facts.value?.ready).toBe(false)
  expect(loopTraceItem(facts).status).toBe('warn')
})

it('reads the sha and the build time LoopTrace documents, git_sha and built_at', async () => {
  const facts = await readLoopTrace(
    env,
    console_({ ...answer, version: 'develop-fff0776', git_sha: 'fff0776', built_at: 't' }) as never,
  )
  expect(facts).toMatchObject({ read: true, value: { gitSha: 'fff0776', buildTime: 't' } })
  expect(loopTraceItem(facts).status).toBe('warn')
})

it('is not read, with the URLs tried, when the Console does not answer', async () => {
  const facts = await readLoopTrace(env, (async () => {
    throw new TypeError('fetch failed')
  }) as never)
  expect(facts).toMatchObject({ read: false, error: 'fetch failed' })
  expect(!facts.read && facts.tried).toContain(`${BASE}/version`)
  expect(!facts.read && facts.tried).toContain(`${BASE}/health/ready`)
  expect(loopTraceItem(facts).status).toBe('unknown')
})

it('is not read when the version route fails or says no version', async () => {
  const failed = await readLoopTrace(env, console_({ code: 'x' }) as never)
  expect(failed).toMatchObject({ read: false })
  const refused = await readLoopTrace(env, (async () => json({}, 401)) as never)
  expect(refused).toMatchObject({
    read: false,
    error: `LoopTrace answered 401 for ${BASE}/version`,
  })
})

it('is not read when the trace base is outside the Console contract', async () => {
  const facts = await readLoopTrace({ FACTORY_TRACE_BASE_URL: 'https://x.example.com/v1' }, vi.fn())
  expect(facts).toMatchObject({ read: false })
  expect(loopTraceItem(facts).status).toBe('unknown')
})

it('shares a read for one minute', async () => {
  const read = vi.fn(async () => readOf(undefined))
  const get = cachedLoopTrace(read)
  vi.useFakeTimers()
  await Promise.all([get(), get()])
  expect(read).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(60_000)
  await get()
  expect(read).toHaveBeenCalledTimes(2)
})
