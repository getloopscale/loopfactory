import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readOf, trustEventsItem, trustItem } from './doctor'
import { readTrust, readTrustEvents } from './trust-health'

let server: Server
let env: Record<string, string>
let version: unknown
let log: unknown
let urls: string[]

beforeEach(async () => {
  version = { name: 'loop-guardrails', version: 'develop-dce7c7e', git_sha: 'dce7c7e' }
  const logged = (validatorName: string, createdAt: string) => ({
    tenantId: 't',
    direction: 'output',
    decision: 'block',
    validatorName,
    category: 'loopfactory',
    redacted: '[block] x',
    createdAt,
  })
  log = {
    events: [
      logged('only_tools', '2026-12-31T11:00:00.000Z'),
      logged('only_tools', '2026-12-31T10:00:00.000Z'),
      logged('public_text', '2026-12-30T13:00:00.000Z'),
      // Older than the doctor's day: the service takes no time filter, so the doctor leaves it out.
      logged('redact_secrets', '2026-12-30T11:00:00.000Z'),
    ],
    has_more: false,
  }
  urls = []
  server = createServer((req, res) => {
    urls.push(req.url ?? '')
    const answer =
      req.url === '/v1/trust/version'
        ? version
        : req.url?.startsWith('/v1/trust/enforcement-events?')
          ? log
          : undefined
    res.writeHead(answer === undefined ? 404 : 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(answer ?? {}))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    FACTORY_TRUST_TOKEN: 'loopscale_live_x',
  }
})

afterEach(async () => {
  if (server.listening) await new Promise<void>((ok) => server.close(() => ok()))
})

it('reads nothing when the trust layer is off', async () => {
  const request = vi.fn()
  expect(await readTrust({}, request as never)).toEqual(readOf(undefined))
  expect(request).not.toHaveBeenCalled()
})

it('shows the build of a stub version answer', async () => {
  const facts = await readTrust(env, fetch)
  expect(facts).toEqual(
    readOf({ name: 'loop-guardrails', build: 'develop-dce7c7e', gitSha: 'dce7c7e' }),
  )
  const item = trustItem(facts)
  expect(item.status).toBe('ok')
  expect(item.cause).toContain('develop-dce7c7e')
})

it('is unknown, with the URL tried, when the stub is down', async () => {
  await new Promise<void>((ok) => server.close(() => ok()))
  const facts = await readTrust(env, fetch)
  expect(facts.read).toBe(false)
  const item = trustItem(facts)
  expect(item.status).toBe('unknown')
  expect(item.cause).toContain(`${env.FACTORY_TRUST_BASE_URL}/version`)
  expect(item.cause).not.toContain('loopscale_live_')
})

it('is unknown when the answer names no build', async () => {
  version = { name: 'loop-guardrails' }
  expect(trustItem(await readTrust(env, fetch)).status).toBe('unknown')
})

it('is unknown, naming the variable, for a base outside the console contract', async () => {
  const item = trustItem(
    await readTrust({ ...env, FACTORY_TRUST_BASE_URL: 'https://x.example/v1/lens' }, fetch),
  )
  expect(item.status).toBe('unknown')
  expect(item.cause).toContain('FACTORY_TRUST_BASE_URL')
})

describe('readTrustEvents (#1960)', () => {
  const NOW = new Date('2026-12-31T12:00:00.000Z')

  it('reads nothing when the trust layer is off', async () => {
    const request = vi.fn()
    expect(await readTrustEvents({}, request as never, NOW)).toEqual(readOf(undefined))
    expect(request).not.toHaveBeenCalled()
  })

  it('counts the events of the last day per policy', async () => {
    const facts = await readTrustEvents(env, fetch, NOW)
    expect(facts).toEqual(readOf({ counts: { only_tools: 2, public_text: 1 } }))
    expect(urls).toEqual(['/v1/trust/enforcement-events?limit=200'])
    const item = trustEventsItem(facts)
    expect(item.status).toBe('ok')
    expect(item.cause).toContain('only_tools 2, public_text 1')
  })

  it('is unknown, with the URL tried and why, for an answer in another shape', async () => {
    log = { total: 3 }
    const item = trustEventsItem(await readTrustEvents(env, fetch, NOW))
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('/v1/trust/enforcement-events?limit=200')
    expect(item.cause).toContain('another shape')
  })

  it('is unknown when the stub is down, without the key', async () => {
    await new Promise<void>((ok) => server.close(() => ok()))
    const item = trustEventsItem(await readTrustEvents(env, fetch, NOW))
    expect(item.status).toBe('unknown')
    expect(item.cause).not.toContain('loopscale_live_')
  })
})
