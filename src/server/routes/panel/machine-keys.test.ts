import { executeWebRequest } from 'loopzero/server/http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MachineKeyView } from '../../../shared/panel'

/** The store, recording every row it is given, so the test reads what would reach the database. */
const store = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  revoked: [] as [number, string][],
}))
vi.mock('../../db', () => ({ getDb: () => ({}) }))
vi.mock('../../panel/machine-key-store', () => ({
  insertKey: async (_db: unknown, row: Record<string, unknown>): Promise<MachineKeyView> => {
    store.rows.push(row)
    return {
      id: store.rows.length,
      name: row.name as string,
      scope: row.scope as MachineKeyView['scope'],
      createdAt: new Date().toISOString(),
      expiresAt: (row.expiresAt as Date).toISOString(),
      revokedAt: null,
      lastUsedAt: null,
      state: 'active',
    }
  },
  listKeys: async () =>
    store.rows.map((row, i) => ({
      id: i + 1,
      name: row.name,
      scope: row.scope,
      createdAt: new Date().toISOString(),
      expiresAt: (row.expiresAt as Date).toISOString(),
      revokedAt: null,
      lastUsedAt: null,
      state: 'active',
    })),
  revokeKey: async (_db: unknown, id: number, actor: string) => {
    if (id > store.rows.length) return false
    store.revoked.push([id, actor])
    return true
  },
}))

import { hashKey } from '../../panel/machine-keys'

import * as one from './machine-keys/[id]'
import * as routes from './machine-keys'

const OWNER = { id: 'owner', role: 'owner', actor: 'owner:github:6766298' }
const KEYED = {
  id: 'owner',
  role: 'owner',
  actor: 'key:ops',
  machine: { id: 1, name: 'ops', scope: 'operator' },
}

const request = (
  method: string,
  subject: object | undefined,
  body?: unknown,
  path = '/api/panel/machine-keys',
  which: Record<string, unknown> = routes,
  params?: Record<string, string>,
) =>
  executeWebRequest(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    which as never,
    {
      ...(params ? { params } : {}),
      middleware: [
        async (_request, context, next) => {
          if (subject) context.subject = subject as never
          return next()
        },
      ],
    },
  )

type Handler = (input: unknown) => Promise<unknown>
/** The handler as the server calls it, with the context in `ctx`. */
const handle = (route: unknown, input: Record<string, unknown>) =>
  (route as { handler: Handler }).handler({
    ctx: { subject: OWNER },
    ...input,
  }) as Promise<Response>

beforeEach(() => {
  store.rows.length = 0
  store.revoked.length = 0
})

describe('the machine keys of the panel (#1756)', () => {
  it('shows the value only in the creation answer, and stores only its hash', async () => {
    const created = await handle(routes.POST, {
      body: { name: 'staging round', scope: 'release_check', days: 30 },
    })
    expect(created.status).toBe(201)
    expect(created.headers.get('cache-control')).toBe('no-store')
    const answer = (await created.json()) as { key: string; machineKey: MachineKeyView }
    expect(answer.key).toMatch(/^lfk_[A-Za-z0-9_-]{43}$/)
    expect(answer.machineKey).toMatchObject({ name: 'staging round', scope: 'release_check' })
    expect(store.rows).toHaveLength(1)
    expect(store.rows[0]).toMatchObject({ hash: hashKey(answer.key), createdBy: OWNER.actor })
    expect(JSON.stringify(store.rows[0])).not.toContain(answer.key)

    const listed = await (await request('GET', OWNER)).text()
    expect(listed).toContain('staging round')
    expect(listed).not.toContain(answer.key)
    expect(listed).not.toContain(hashKey(answer.key))
  })

  it('refuses a scope outside the list and an expiry past 90 days', async () => {
    for (const body of [
      { name: 'k', scope: 'owner', days: 30 },
      { name: 'k', scope: 'operator', days: 91 },
      { name: 'k', scope: 'operator', days: 0 },
      { name: '', scope: 'operator', days: 1 },
    ])
      expect((await request('POST', OWNER, body)).status, JSON.stringify(body)).toBe(400)
    expect(store.rows).toEqual([])
  })

  it('is refused to a machine key, whatever its scope, and to anyone not signed in', async () => {
    for (const subject of [KEYED, undefined, { id: 'person:2', role: 'pm' }]) {
      expect((await request('GET', subject)).status).toBe(403)
      expect(
        (await request('POST', subject, { name: 'k', scope: 'operator', days: 1 })).status,
      ).toBe(403)
    }
    expect(store.rows).toEqual([])
  })

  it('revokes a key, recording who did, and answers 404 for no such key', async () => {
    await handle(routes.POST, { body: { name: 'k', scope: 'operator', days: 1 } })
    expect(await handle(one.DELETE, { params: { id: 1 } })).toEqual({ ok: true })
    expect(store.revoked).toEqual([[1, OWNER.actor]])
    const missing = await handle(one.DELETE, { params: { id: 9 } })
    expect(missing.status).toBe(404)
    const byKey = await request('DELETE', KEYED, undefined, '/api/panel/machine-keys/1', one, {
      id: '1',
    })
    expect(byKey.status).toBe(403)
  })
})
