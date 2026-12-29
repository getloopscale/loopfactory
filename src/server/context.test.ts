import { executeWebRequest } from 'loopzero/server/http'
import { describe, expect, it } from 'vitest'

import { createContext } from './context'
import type { KeyLookup } from './panel/machine-key-auth'
import { mintKey, type StoredKey } from './panel/machine-keys'
import * as people from './routes/panel/people'
import * as setup from './routes/panel/setup'

function keyOf(scope: StoredKey['scope'], over: Partial<StoredKey> = {}) {
  const minted = mintKey({ name: 'round', scope, days: 30 }, 'owner:github:1')
  const key: StoredKey = {
    ...minted.row,
    id: 2,
    createdAt: new Date(),
    revokedAt: null,
    lastUsedAt: null,
    ...over,
  }
  const keys: KeyLookup = { find: async () => key, touch: async () => {} }
  return { value: minted.key, keys }
}

/** Runs one route behind the context the server builds, as the server does for every request. */
async function through(
  routes: Record<string, unknown>,
  url: string,
  method: string,
  headers: Record<string, string>,
  keys: KeyLookup,
): Promise<Response> {
  const node = { url, method, headers }
  let ctx: { subject?: unknown }
  try {
    ctx = await createContext({ request: node as never, keys })
  } catch (error) {
    const e = error as { status?: number; message?: string }
    return Response.json({ message: e.message }, { status: e.status ?? 500 })
  }
  return executeWebRequest(
    new Request(`http://localhost${url}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body:
        method === 'GET'
          ? undefined
          : JSON.stringify({ provider: 'github', account: 'x', role: 'pm' }),
    }),
    routes as never,
    {
      middleware: [
        async (_request, context, next) => {
          if (ctx.subject) context.subject = ctx.subject as never
          return next()
        },
      ],
    },
  )
}

describe('the context of a request with a machine key (#1756)', () => {
  it('is the owner, recorded by the key, for a request inside its scope', async () => {
    const k = keyOf('release_check')
    const ctx = await createContext({
      request: {
        url: '/api/panel/setup',
        method: 'GET',
        headers: { authorization: `Bearer ${k.value}` },
      } as never,
      keys: k.keys,
    })
    expect(ctx).toMatchObject({ subject: { id: 'owner', role: 'owner', actor: 'key:round' } })
  })

  it('answers 403 naming the scope a release_check key lacks for a panel action outside it', async () => {
    const k = keyOf('release_check')
    const response = await through(
      people,
      '/api/panel/people',
      'POST',
      { authorization: `Bearer ${k.value}` },
      k.keys,
    )
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('lacks the scope operator')
  })

  it('answers 403 for a self_deploy_gate key on what a round reads', async () => {
    const k = keyOf('self_deploy_gate')
    const response = await through(
      setup,
      '/api/panel/setup',
      'GET',
      { authorization: `Bearer ${k.value}` },
      k.keys,
    )
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('lacks the scope release_check')
  })

  it.each([
    ['revoked', { revokedAt: new Date() }],
    ['expired', { expiresAt: new Date(Date.now() - 1000) }],
  ])('throws a 401 for a %s key, before any route runs', async (_state, over) => {
    const k = keyOf('operator', over)
    const response = await through(
      setup,
      '/api/panel/setup',
      'GET',
      { authorization: `Bearer ${k.value}` },
      k.keys,
    )
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain(k.value)
  })

  it('is nobody for a key sent as a cookie', async () => {
    const k = keyOf('operator')
    expect(
      await createContext({
        request: {
          url: '/api/panel/setup',
          method: 'GET',
          headers: { cookie: `loopfactory_panel=${k.value}` },
        } as never,
        keys: k.keys,
      }),
    ).toEqual({})
  })
})
