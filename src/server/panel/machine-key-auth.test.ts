import { describe, expect, it, vi } from 'vitest'

import { bearerOf, machineSubject, pathOf, type KeyLookup } from './machine-key-auth'
import { mintKey, type StoredKey } from './machine-keys'

const NOW = new Date('2026-12-29T12:00:00Z')

function stored(scope: StoredKey['scope'], over: Partial<StoredKey> = {}) {
  const minted = mintKey({ name: `${scope} key`, scope, days: 30 }, 'owner:github:1', NOW)
  const key: StoredKey = {
    ...minted.row,
    id: 4,
    createdAt: NOW,
    revokedAt: null,
    lastUsedAt: null,
    ...over,
  }
  const touched: number[] = []
  const lookup: KeyLookup = {
    find: async (value) => (value === minted.key ? key : undefined),
    touch: async (id) => void touched.push(id),
  }
  return { value: minted.key, key, lookup, touched }
}

const request = (path: string, headers: Record<string, string> = {}, method = 'GET') => ({
  url: path,
  method,
  headers,
})
const bearer = (value: string) => ({ authorization: `Bearer ${value}` })
const silent = () => {}

describe('a request with a machine key (#1756)', () => {
  it('acts as the owner inside its scope, recorded by its name', async () => {
    const k = stored('release_check')
    const subject = await machineSubject(
      request('/api/panel/setup', bearer(k.value)),
      k.lookup,
      NOW,
      silent,
    )
    expect(subject).toEqual({
      id: 'owner',
      role: 'owner',
      actor: 'key:release_check key',
      machine: { id: 4, name: 'release_check key', scope: 'release_check' },
    })
    expect(k.touched).toEqual([4])
  })

  it.each([
    '/api/agents/chat',
    '/api/agents/chat-codex',
    '/api/agents/chat/approve/abc123',
    '/api/agents/chat-codex/approve/abc123',
  ])(
    'is itself, never the owner, on the chat route %s, so its approvals are its own (#1815)',
    async (path) => {
      const k = stored('release_check')
      const subject = await machineSubject(
        request(path, bearer(k.value), 'POST'),
        k.lookup,
        NOW,
        silent,
      )
      expect(subject).toEqual({
        id: 'key:4',
        role: 'machine',
        actor: 'key:release_check key',
        machine: { id: 4, name: 'release_check key', scope: 'release_check' },
      })
    },
  )

  it('refuses every other scope on the chat, naming the scope it lacks (#1815)', async () => {
    for (const scope of ['operator', 'self_deploy_gate'] as const) {
      const k = stored(scope)
      const subject = await machineSubject(
        request('/api/agents/chat', bearer(k.value), 'POST'),
        k.lookup,
        NOW,
        silent,
      )
      expect(subject).toMatchObject({
        id: 'key:4',
        refusal: `the key ${scope} key has the scope ${scope} and lacks the scope release_check`,
      })
    }
  })

  it('is a subject refused with the scope it lacks outside its scope', async () => {
    const k = stored('release_check')
    const subject = await machineSubject(
      request('/api/panel/people', bearer(k.value), 'POST'),
      k.lookup,
      NOW,
      silent,
    )
    expect(subject).toMatchObject({
      id: 'key:4',
      role: 'machine',
      refusal: 'the key release_check key has the scope release_check and lacks the scope operator',
    })
  })

  it.each([
    ['revoked', { revokedAt: NOW }],
    ['expired', { expiresAt: NOW }],
  ])('answers 401 for a %s key', async (state, over) => {
    const k = stored('operator', over)
    const error = await machineSubject(
      request('/api/panel/tasks', bearer(k.value)),
      k.lookup,
      NOW,
      silent,
    ).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'AUTH_REQUIRED', status: 401 })
    expect((error as Error).message).toContain(state)
    expect((error as Error).message).not.toContain(k.value)
  })

  it('answers 401 for an unknown key, a bearer that is not a key and a store that does not answer', async () => {
    const k = stored('operator')
    const failing: KeyLookup = {
      find: async () => Promise.reject(new Error('down')),
      touch: async () => {},
    }
    for (const [value, lookup] of [
      ['lfk_' + 'z'.repeat(43), k.lookup],
      ['not-a-key', k.lookup],
      [k.value, failing],
    ] as const) {
      await expect(
        machineSubject(request('/api/panel/tasks', bearer(value)), lookup, NOW, silent),
      ).rejects.toMatchObject({ status: 401 })
    }
  })

  it('never reads a key from a cookie or a query parameter', async () => {
    const k = stored('operator')
    const find = vi.fn(k.lookup.find)
    const lookup = { ...k.lookup, find }
    expect(
      await machineSubject(
        request('/api/panel/tasks', { cookie: `loopfactory_panel=${k.value}` }),
        lookup,
        NOW,
        silent,
      ),
    ).toBeNull()
    expect(
      await machineSubject(
        request(`/api/panel/tasks?key=${k.value}&authorization=Bearer%20${k.value}`),
        lookup,
        NOW,
        silent,
      ),
    ).toBeNull()
    expect(find).not.toHaveBeenCalled()
  })

  it('leaves the bearers of other routes, such as a webhook, alone', async () => {
    expect(
      bearerOf(request('/webhooks/looptrace', bearer('lfk_' + 'a'.repeat(43)))),
    ).toBeUndefined()
    expect(bearerOf(request('/api/agents/assist', bearer('x')))).toBe('x')
  })

  it('records every request with the name and never the value', async () => {
    const k = stored('self_deploy_gate')
    const lines: string[] = []
    await machineSubject(request('/api/panel/tasks?x=1', bearer(k.value)), k.lookup, NOW, (l) =>
      lines.push(l),
    )
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toEqual({
      event: 'machine_key_request',
      key: 'self_deploy_gate key',
      scope: 'self_deploy_gate',
      method: 'GET',
      path: '/api/panel/tasks',
      allowed: true,
    })
    expect(lines[0]).not.toContain(k.value)
  })

  it('judges the path with its dot segments resolved', () => {
    expect(pathOf('/api/panel/tasks/../machine-keys')).toBe('/api/panel/machine-keys')
  })
})
