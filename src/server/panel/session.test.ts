import { createSessionManagerWeb } from 'loopzero/server/auth'
import { describe, expect, it } from 'vitest'

import {
  logoutHeaders,
  namesAccount,
  ownerFromNodeRequest,
  sessionFromNodeRequest,
  subjectOfSession,
} from './session'

const SECRET = 's'.repeat(40)
const env = { FACTORY_PANEL_SECRET: SECRET }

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

describe('the owner session', () => {
  it('signs in the owner whose cookie names the account that proved it', async () => {
    const cookie = await cookieWith({ owner: true, via: 'github:6766298' })
    expect(await ownerFromNodeRequest(nodeRequest(cookie), env)).toBe(true)
  })

  it('is nobody for a cookie the token login wrote, or one that names no account (#1756)', async () => {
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
      await ownerFromNodeRequest(nodeRequest(cookie), { FACTORY_PANEL_SECRET: 'x'.repeat(40) }),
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
