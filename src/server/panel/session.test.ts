import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  login,
  loginConfigured,
  logoutHeaders,
  ownerFromNodeRequest,
  sessionFromNodeRequest,
  subjectOfSession,
  tokenMatches,
} from './session'

const TOKEN = 't'.repeat(40)
const SECRET = 's'.repeat(40)
const env = { FACTORY_PANEL_TOKEN: TOKEN, FACTORY_PANEL_SECRET: SECRET }

const cookieOf = (headers: Headers) => (headers.get('set-cookie') ?? '').split(';')[0]
const nodeRequest = (cookie: string) => ({ headers: { cookie } }) as never

describe('tokenMatches', () => {
  it('accepts the token and nothing else', () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true)
    expect(tokenMatches(`${TOKEN}x`, TOKEN)).toBe(false)
    expect(tokenMatches('', TOKEN)).toBe(false)
  })

  it('accepts nothing when the expected token is missing or too short to be one', () => {
    expect(tokenMatches('', undefined)).toBe(false)
    expect(tokenMatches('short', 'short')).toBe(false)
  })
})

describe('login', () => {
  it('issues a session cookie for the right token, and that cookie signs the owner in', async () => {
    const outcome = await login(TOKEN, 'client-ok', env)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const cookie = cookieOf(outcome.headers)
    expect(cookie).toMatch(/^loopfactory_panel=/)
    expect(outcome.headers.get('set-cookie')).toMatch(/HttpOnly/i)
    expect(await ownerFromNodeRequest(nodeRequest(cookie), env)).toBe(true)
  })

  it('issues a cookie that lasts one week', async () => {
    const outcome = await login(TOKEN, 'client-week', env)
    if (!outcome.ok) throw new Error('login failed')
    expect(outcome.headers.get('set-cookie')).toMatch(/(^|;\s*)Max-Age=604800(;|$)/i)
  })

  describe('in production', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('issues the cookie with Secure', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      // In production LoopZero refuses a secret that does not look generated.
      const secret = '3f9a1c7e5b2d8046af13ce97b5d20e8c4a6f1b3d9e7c5a20'
      const outcome = await login(TOKEN, 'client-production', {
        ...env,
        FACTORY_PANEL_SECRET: secret,
      })
      if (!outcome.ok) throw new Error('login failed')
      expect(outcome.headers.get('set-cookie')).toMatch(/(^|;\s*)Secure(;|$)/i)
    })
  })

  it('refuses a wrong token, and refuses wrong ones with 429 after five', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 7; i++) {
      const outcome = await login('wrong', 'client-bad', env)
      statuses.push(outcome.ok ? 200 : outcome.status)
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429])
    // Another client is not affected.
    expect(await login('wrong', 'client-other', env)).toMatchObject({ status: 401 })
  })

  it('lets the right token sign in after five wrong ones', async () => {
    for (let i = 0; i < 5; i++) await login('wrong', 'client-owner', env)
    const outcome = await login(TOKEN, 'client-owner', env)
    if (!outcome.ok) throw new Error(`login refused: ${outcome.status}`)
    expect(await ownerFromNodeRequest(nodeRequest(cookieOf(outcome.headers)), env)).toBe(true)
    // A sign-in clears the count, so a later slip is a plain 401.
    expect(await login('wrong', 'client-owner', env)).toMatchObject({ status: 401 })
  })

  it('says it is not configured instead of letting anyone in', async () => {
    expect(await login(TOKEN, 'c', {})).toMatchObject({ ok: false, status: 503 })
    expect(await login(TOKEN, 'c', { FACTORY_PANEL_TOKEN: TOKEN })).toMatchObject({ status: 503 })
    expect(await login(TOKEN, 'c', { ...env, FACTORY_PANEL_SECRET: 'short' })).toMatchObject({
      status: 503,
    })
    expect(await login('short', 'c', { ...env, FACTORY_PANEL_TOKEN: 'short' })).toMatchObject({
      status: 503,
    })
  })

  it('names the two variables when it is not configured', async () => {
    const outcome = await login(TOKEN, 'c', {})
    if (outcome.ok) throw new Error('signed in with nothing configured')
    expect(outcome.reason).toContain('FACTORY_PANEL_TOKEN')
    expect(outcome.reason).toContain('FACTORY_PANEL_SECRET')
  })
})

describe('loginConfigured', () => {
  it('agrees with login on what can sign anyone in', async () => {
    const cases: NodeJS.ProcessEnv[] = [
      {},
      { FACTORY_PANEL_TOKEN: TOKEN },
      { FACTORY_PANEL_SECRET: SECRET },
      { ...env, FACTORY_PANEL_SECRET: 'short' },
      { ...env, FACTORY_PANEL_TOKEN: 'short' },
      env,
    ]
    const answers = await Promise.all(
      cases.map(async (e, i) => {
        const outcome = await login('wrong', `client-configured-${i}`, e)
        return [loginConfigured(e), outcome.ok || outcome.status !== 503]
      }),
    )
    for (const [configured, usable] of answers) expect(configured).toBe(usable)
    expect(answers.map(([configured]) => configured)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
    ])
  })
})

describe('the owner session', () => {
  it('is not valid without a cookie, with a forged one, or with another secret', async () => {
    expect(await ownerFromNodeRequest(nodeRequest(''), env)).toBe(false)
    expect(await ownerFromNodeRequest(nodeRequest('loopfactory_panel=forged'), env)).toBe(false)

    const outcome = await login(TOKEN, 'client-secret', env)
    if (!outcome.ok) throw new Error('login failed')
    const cookie = cookieOf(outcome.headers)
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
})

describe('the subject of a session (#1192)', () => {
  it('is the owner for the token login, recorded as the token', async () => {
    const outcome = await login(TOKEN, 'subject-client', env)
    if (!outcome.ok) throw new Error('login failed')
    const session = await sessionFromNodeRequest(
      nodeRequest(cookieOf(outcome.headers) as string),
      env,
    )
    expect(session).toEqual({ owner: true, via: 'token' })
    expect(await subjectOfSession(session, async () => null)).toEqual({
      id: 'owner',
      role: 'owner',
      actor: 'owner:token',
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
