import { createSessionManagerWeb } from 'loopzero/server/auth'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { mintKey } from './machine-keys'
import { panelSessions } from './oauth'
import * as session from './session'
import {
  logoutHeaders,
  namesAccount,
  ownerFromNodeRequest,
  sessionFromNodeRequest,
  subjectOfSession,
} from './session'

const SECRET = 's'.repeat(40)
const env = { FACTORY_PANEL_SECRET: SECRET }

const cookieOf = (headers: Headers) => (headers.get('set-cookie') ?? '').split(';')[0]
const nodeRequest = (cookie: string) => ({ headers: { cookie } }) as never

/** A panel cookie sealed with the secret, holding whatever shape a sign-in once wrote. */
async function cookieWith(session: object, secret = SECRET): Promise<string> {
  const headers = new Headers()
  await createSessionManagerWeb<object>({
    secret,
    cookieName: 'loopfactory_panel',
    maxAge: 3600,
  }).createSession(headers, session)
  return (headers.get('set-cookie') ?? '').split(';')[0] as string
}

/** The headers of an owner sign-in with an account, as the OAuth callback writes them. */
async function accountSignIn(via = 'github:6766298', secret = SECRET): Promise<Headers> {
  const headers = new Headers()
  await panelSessions(secret).createSessionWeb?.(headers, { kind: 'owner', via })
  return headers
}

describe('the token login is gone (#1756)', () => {
  it('exports no token comparison and no token sign-in', () => {
    expect(session).not.toHaveProperty('tokenMatches')
    expect(session).not.toHaveProperty('login')
    expect(session).not.toHaveProperty('loginConfigured')
    expect(session).not.toHaveProperty('NOT_CONFIGURED')
  })

  it('never takes a machine key sent as the panel cookie', async () => {
    const { key } = mintKey({ name: 'gate', scope: 'self_deploy_gate', days: 30 }, 'owner:github:1')
    expect(await sessionFromNodeRequest(nodeRequest(`loopfactory_panel=${key}`), env)).toBeNull()
    expect(await ownerFromNodeRequest(nodeRequest(`loopfactory_panel=${key}`), env)).toBe(false)
  })
})

describe('login', () => {
  it('issues an HttpOnly session cookie for an owner account, and that cookie signs the owner in', async () => {
    const headers = await accountSignIn()
    const cookie = cookieOf(headers)
    expect(cookie).toMatch(/^loopfactory_panel=/)
    expect(headers.get('set-cookie')).toMatch(/HttpOnly/i)
    expect(await ownerFromNodeRequest(nodeRequest(cookie), env)).toBe(true)
  })

  it('issues a cookie that lasts one week', async () => {
    const headers = await accountSignIn()
    expect(headers.get('set-cookie')).toMatch(/(^|;\s*)Max-Age=604800(;|$)/i)
  })

  describe('in production', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('issues the cookie with Secure', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      // In production LoopZero refuses a secret that does not look generated.
      const secret = '3f9a1c7e5b2d8046af13ce97b5d20e8c4a6f1b3d9e7c5a20'
      const headers = await accountSignIn('google:boss@example.com', secret)
      expect(headers.get('set-cookie')).toMatch(/(^|;\s*)Secure(;|$)/i)
    })
  })

  it('says it is not configured instead of letting anyone in', async () => {
    const cookie = cookieOf(await accountSignIn())
    expect(await sessionFromNodeRequest(nodeRequest(cookie), {})).toBeNull()
    expect(
      await sessionFromNodeRequest(nodeRequest(cookie), { FACTORY_PANEL_TOKEN: 't'.repeat(40) }),
    ).toBeNull()
    expect(
      await sessionFromNodeRequest(nodeRequest(cookie), { ...env, FACTORY_PANEL_SECRET: 'short' }),
    ).toBeNull()
    expect(await sessionFromNodeRequest(nodeRequest(cookie), env)).toEqual({
      owner: true,
      via: 'github:6766298',
    })
  })
})

describe('the owner session', () => {
  it('signs in the owner whose cookie names the account that proved it', async () => {
    const cookie = await cookieWith({ owner: true, via: 'github:6766298' })
    expect(await ownerFromNodeRequest(nodeRequest(cookie), env)).toBe(true)
  })

  it('is nobody for a cookie the token login wrote, or one that names no account', async () => {
    for (const session of [
      { owner: true, via: 'token' },
      { owner: true },
      { owner: true, via: '' },
    ]) {
      const cookie = await cookieWith(session)
      expect(await sessionFromNodeRequest(nodeRequest(cookie), env)).toBeNull()
      expect(await ownerFromNodeRequest(nodeRequest(cookie), env)).toBe(false)
    }
  })

  it('reads FACTORY_PANEL_TOKEN never: setting it lets nobody in', async () => {
    const cookie = await cookieWith({ owner: true, via: 'token' })
    expect(
      await ownerFromNodeRequest(nodeRequest(cookie), {
        ...env,
        FACTORY_PANEL_TOKEN: 't'.repeat(40),
      }),
    ).toBe(false)
  })

  it('is not valid without a cookie, with a forged one, or with another secret', async () => {
    expect(await ownerFromNodeRequest(nodeRequest(''), env)).toBe(false)
    expect(await ownerFromNodeRequest(nodeRequest('loopfactory_panel=forged'), env)).toBe(false)
    const cookie = await cookieWith({ owner: true, via: 'google:boss@example.com' })
    expect(
      await ownerFromNodeRequest(nodeRequest(cookie), {
        ...env,
        FACTORY_PANEL_SECRET: 'x'.repeat(40),
      }),
    ).toBe(false)
    expect(await ownerFromNodeRequest(nodeRequest(cookie), {})).toBe(false)
  })

  it('is cleared by logging out', () => {
    expect(logoutHeaders(env).get('set-cookie')).toMatch(/loopfactory_panel=;|Max-Age=0|Expires=/i)
  })

  it('names an account only as <provider>:<account>', () => {
    expect(namesAccount('github:1')).toBe(true)
    expect(namesAccount('google:a@b.c')).toBe(true)
    for (const via of ['token', '', undefined, 'legacy', ':x'])
      expect(namesAccount(via)).toBe(false)
  })
})

describe('the subject of a session (#1192)', () => {
  it('is the owner recorded by the account that signed in', async () => {
    const cookie = await cookieWith({ owner: true, via: 'github:6766298' })
    const session = await sessionFromNodeRequest(nodeRequest(cookie), env)
    expect(session).toEqual({ owner: true, via: 'github:6766298' })
    expect(await subjectOfSession(session, async () => null)).toEqual({
      id: 'owner',
      role: 'owner',
      actor: 'owner:github:6766298',
    })
  })

  it("takes a person's role from the list on every request, never from the cookie", async () => {
    let role: 'pm' | 'requester' = 'pm'
    const byId = async (id: number) => (id === 5 ? { id, role } : null)
    const session = { person: 5, role: 'requester' as const }
    expect(await subjectOfSession(session, byId)).toMatchObject({ id: 'person:5', role: 'pm' })
    role = 'requester'
    expect(await subjectOfSession(session, byId)).toMatchObject({ role: 'requester' })
  })

  it('reads a viewer session and takes the viewer role from the list (#1238)', async () => {
    const byId = async (id: number) => (id === 9 ? { id, role: 'viewer' as const } : null)
    expect(await subjectOfSession({ person: 9, role: 'viewer' }, byId)).toMatchObject({
      id: 'person:9',
      role: 'viewer',
    })
  })

  it('is nobody for a person the list no longer holds, or for no session', async () => {
    expect(await subjectOfSession({ person: 5, role: 'pm' }, async () => null)).toBeNull()
    expect(await subjectOfSession(null, async () => ({ id: 1, role: 'pm' }))).toBeNull()
  })
})
