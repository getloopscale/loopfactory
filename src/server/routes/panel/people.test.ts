import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** A database that records what the people store writes, enough for one change of each kind. */
const store = vi.hoisted(() => {
  const state = {
    people: new Map<number, Record<string, unknown>>(),
    changes: [] as Record<string, unknown>[],
    next: 1,
  }
  const tableName = (table: unknown) =>
    (table as Record<symbol, string>)[Symbol.for('drizzle:Name')]
  const rowOf = (values: Record<string, unknown>): Record<string, unknown> => ({
    ...values,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const tx = {
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        if (tableName(table) === 'panel_person_change') {
          state.changes.push(values)
          return Promise.resolve()
        }
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              const row = rowOf({ id: state.next++, ...values })
              state.people.set(row.id as number, row)
              return [row]
            },
          }),
        }
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({ for: async () => [...state.people.values()].slice(0, 1) }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            const [row] = [...state.people.values()]
            Object.assign(row as object, values)
            return [row]
          },
        }),
      }),
    }),
    delete: () => ({
      where: () => ({
        returning: async () => {
          const [row] = [...state.people.values()]
          state.people.clear()
          return row ? [row] : []
        },
      }),
    }),
  }
  const db = { transaction: async (work: (t: typeof tx) => unknown) => work(tx) }
  return { state, db }
})
vi.mock('../../db', () => ({ getDb: () => store.db }))

import { createContext } from '../../context'
import { panelSessions } from '../../panel/oauth'
import { login } from '../../panel/session'

import { DELETE, PATCH } from './people/[id]'
import { POST } from './people'

type Handler = (input: unknown) => Promise<unknown>
const call = (route: unknown, input: unknown) => (route as { handler: Handler }).handler(input)

const SECRET = 's'.repeat(40)
const TOKEN = 't'.repeat(40)

/** The context the server builds for a request that carries the cookie. */
const contextFor = (cookie: string) =>
  createContext({ request: { headers: { cookie } } as never }) as Promise<{ subject?: unknown }>

async function oauthOwnerCookie(via: string) {
  const headers = new Headers()
  await panelSessions(SECRET).createSessionWeb?.(headers, { kind: 'owner', via })
  return (headers.get('set-cookie') ?? '').split(';')[0] as string
}

beforeEach(() => {
  vi.stubEnv('FACTORY_PANEL_SECRET', SECRET)
  vi.stubEnv('FACTORY_PANEL_TOKEN', TOKEN)
  vi.stubEnv('FACTORY_OWNER_GITHUB_IDS', '6766298')
  store.state.people.clear()
  store.state.changes.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ id: 583231, login: 'octocat' })),
  )
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('who a change to the list is recorded as (#1192)', () => {
  it('is the GitHub account that signed the owner in, from the request to the change row', async () => {
    const ctx = await contextFor(await oauthOwnerCookie('github:6766298'))
    const added = (await call(POST, {
      body: { provider: 'github', account: 'octocat', role: 'requester' },
      ctx,
    })) as { id: number; account: string }
    expect(added.account).toBe('583231')
    await call(PATCH, { params: { id: added.id }, body: { role: 'pm' }, ctx })
    await call(DELETE, { params: { id: added.id }, ctx })
    expect(store.state.changes.map((c) => [c.action, c.actor])).toEqual([
      ['add', 'owner:github:6766298'],
      ['change', 'owner:github:6766298'],
      ['remove', 'owner:github:6766298'],
    ])
  })

  it('is the verified Google address for an owner signed in with Google', async () => {
    const ctx = await contextFor(await oauthOwnerCookie('google:boss@example.com'))
    await call(POST, { body: { provider: 'google', account: 'Ana@Example.com', role: 'pm' }, ctx })
    expect(store.state.changes).toMatchObject([
      { action: 'add', account: 'ana@example.com', actor: 'owner:google:boss@example.com' },
    ])
  })

  it('is the token for the token login', async () => {
    const outcome = await login(TOKEN, 'people-test')
    if (!outcome.ok) throw new Error('login failed')
    const cookie = (outcome.headers.get('set-cookie') ?? '').split(';')[0] as string
    await call(POST, {
      body: { provider: 'github', account: 'octocat', role: 'pm' },
      ctx: await contextFor(cookie),
    })
    expect(store.state.changes).toMatchObject([{ actor: 'owner:token' }])
  })

  it('is a legacy owner for a cookie written before sessions named their account', async () => {
    const { createSessionManagerWeb } = await import('loopzero/server/auth')
    const headers = new Headers()
    await createSessionManagerWeb<{ owner: true }>({
      secret: SECRET,
      cookieName: 'loopfactory_panel',
      maxAge: 3600,
    }).createSession(headers, { owner: true })
    const cookie = (headers.get('set-cookie') ?? '').split(';')[0] as string
    await call(POST, {
      body: { provider: 'github', account: 'octocat', role: 'pm' },
      ctx: await contextFor(cookie),
    })
    expect(store.state.changes).toMatchObject([{ actor: 'owner:legacy' }])
  })

  it('records nothing for a context with no actor, rather than a generic owner', async () => {
    await expect(
      call(POST, {
        body: { provider: 'github', account: 'octocat', role: 'pm' },
        ctx: { subject: { id: 'owner' } },
      }),
    ).rejects.toThrow(/who made it/)
    expect(store.state.changes).toEqual([])
  })
})

describe('the roles the owner may give (#1238)', () => {
  type Schema = { safeParse: (v: unknown) => { success: boolean } }
  const bodyOf = (route: unknown) => (route as { body: Schema }).body

  it('accepts a viewer when adding a person and when changing a role, and no role it does not know', () => {
    const add = { provider: 'github', account: 'octocat' }
    expect(bodyOf(POST).safeParse({ ...add, role: 'viewer' }).success).toBe(true)
    expect(bodyOf(PATCH).safeParse({ role: 'viewer' }).success).toBe(true)
    expect(bodyOf(PATCH).safeParse({ role: 'owner' }).success).toBe(false)
  })

  it('records a change of a person to viewer', async () => {
    const ctx = await contextFor(await oauthOwnerCookie('github:6766298'))
    const added = (await call(POST, {
      body: { provider: 'github', account: 'octocat', role: 'requester' },
      ctx,
    })) as { id: number }
    await call(PATCH, { params: { id: added.id }, body: { role: 'viewer' }, ctx })
    expect(store.state.people.get(added.id)).toMatchObject({ role: 'viewer' })
    expect(store.state.changes.map((c) => c.action)).toEqual(['add', 'change'])
  })
})
