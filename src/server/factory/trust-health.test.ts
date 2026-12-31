import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { readOf, trustItem } from './doctor'
import { readTrust } from './trust-health'

let server: Server
let env: Record<string, string>
let version: unknown

beforeEach(async () => {
  version = { name: 'loop-guardrails', version: 'develop-dce7c7e', gitSha: 'dce7c7e' }
  server = createServer((req, res) => {
    res.writeHead(req.url === '/v1/trust/version' ? 200 : 404, {
      'content-type': 'application/json',
    })
    res.end(JSON.stringify(req.url === '/v1/trust/version' ? version : {}))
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
