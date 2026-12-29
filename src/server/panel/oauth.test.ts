import { createSign, generateKeyPairSync } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  enabledProviders,
  finishSignIn,
  ownerAccounts,
  panelSessions,
  startSignIn,
  type PeopleLookup,
} from './oauth'
import { ownerFromNodeRequest, sessionFromNodeRequest, subjectOfSession } from './session'

const SECRET = 's'.repeat(40)
const PM_ID = 4242

/** A list of people held in memory, keyed by `<provider>:<account>`. */
function listOf(
  entries: Record<string, { id: number; role: 'pm' | 'requester' | 'viewer' }>,
): PeopleLookup {
  return {
    byAccount: async (provider, account) => entries[`${provider}:${account}`] ?? null,
    byId: async (id) => Object.values(entries).find((p) => p.id === id) ?? null,
  }
}
const NOBODY = listOf({})
const OWNER_ID = 6766298
const STRANGER_ID = 1
const env = {
  FACTORY_PANEL_SECRET: SECRET,
  FACTORY_PANEL_URL: 'https://factory.example.com',
  FACTORY_OWNER_GITHUB_IDS: String(OWNER_ID),
  FACTORY_OWNER_GOOGLE_EMAILS: 'Owner@Example.com',
  FACTORY_GITHUB_OAUTH_CLIENT_ID: 'gh-client',
  FACTORY_GITHUB_OAUTH_CLIENT_SECRET: 'gh-secret',
  FACTORY_GOOGLE_OAUTH_CLIENT_ID: 'google-client',
  FACTORY_GOOGLE_OAUTH_CLIENT_SECRET: 'google-secret',
}

/** Every `Set-Cookie` of a response, as `name=value` pairs a browser would send back. */
function cookiesOf(response: Response): string[] {
  return response.headers.getSetCookie().map((line) => line.split(';')[0] as string)
}

/** GitHub answering the token exchange, the profile and the e-mails for the user `id`. */
function githubAnswersAs(id: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith('/login/oauth/access_token'))
        return Response.json({ access_token: 'user-token', token_type: 'bearer', scope: '' })
      if (url.endsWith('/user/emails'))
        return Response.json([{ email: 'someone@example.com', primary: true, verified: true }])
      if (url.endsWith('/user'))
        return Response.json({ id, login: `user${id}`, name: null, email: null, avatar_url: null })
      return new Response('unexpected', { status: 500 })
    }),
  )
}

/** Runs the whole GitHub round trip as a browser would: start, then the callback with its state. */
async function signInWithGithub(e: NodeJS.ProcessEnv, people: PeopleLookup = NOBODY) {
  const start = await startSignIn(
    'github',
    new Request('https://factory.example.com/api/panel/auth/github/start'),
    e,
  )
  const location = new URL(start.headers.get('location') ?? '')
  const state = location.searchParams.get('state') ?? ''
  const callback = new Request(
    `https://factory.example.com/api/panel/auth/github/callback?code=the-code&state=${state}`,
    { headers: { cookie: cookiesOf(start).join('; ') } },
  )
  return { start, location, end: await finishSignIn('github', callback, e, people) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('enabledProviders', () => {
  it('offers both providers when each has credentials and an owner account of its kind', () => {
    expect(enabledProviders(env)).toEqual(['github', 'google'])
  })

  it('offers none without the panel address or the session secret', () => {
    expect(enabledProviders({ ...env, FACTORY_PANEL_URL: '' })).toEqual([])
    expect(enabledProviders({ ...env, FACTORY_PANEL_SECRET: 'short' })).toEqual([])
  })

  it('offers a provider with no owner account of its kind, for the people on the list (#1192)', () => {
    expect(enabledProviders({ ...env, FACTORY_OWNER_GOOGLE_EMAILS: '' })).toEqual([
      'github',
      'google',
    ])
    expect(enabledProviders({ ...env, FACTORY_OWNER_GITHUB_IDS: '' })).toEqual(['github', 'google'])
  })

  it('offers both when only the token proves the owner', () => {
    const tokenOnly = { ...env, FACTORY_OWNER_GITHUB_IDS: '', FACTORY_OWNER_GOOGLE_EMAILS: '' }
    expect(enabledProviders(tokenOnly)).toEqual(['github', 'google'])
  })

  it('hides a provider whose client secret is missing', () => {
    expect(enabledProviders({ ...env, FACTORY_GITHUB_OAUTH_CLIENT_SECRET: '' })).toEqual(['google'])
  })

  it('takes the GitHub App client id when no OAuth client id of its own is set', () => {
    const e = { ...env, FACTORY_GITHUB_OAUTH_CLIENT_ID: '', GITHUB_APP_CLIENT_ID: 'app-client' }
    expect(enabledProviders(e)).toContain('github')
  })

  it('refuses a plain http panel address outside localhost', () => {
    expect(() =>
      enabledProviders({ ...env, FACTORY_PANEL_URL: 'http://factory.example.com' }),
    ).toThrow(/must be https/)
  })
})

describe('ownerAccounts', () => {
  it('reads GitHub ids as numbers and Google e-mails without case', () => {
    expect(
      ownerAccounts({
        FACTORY_OWNER_GITHUB_IDS: ' 1, 22 ',
        FACTORY_OWNER_GOOGLE_EMAILS: 'A@B.com',
      }),
    ).toEqual({
      github: [1, 22],
      google: ['a@b.com'],
    })
  })

  it('throws for a GitHub login where an id belongs, instead of leaving the list empty', () => {
    expect(() => ownerAccounts({ FACTORY_OWNER_GITHUB_IDS: 'paulohenriquevn' })).toThrow(
      /numeric GitHub id/,
    )
  })
})

describe('panelSessions', () => {
  it('writes the panel cookie, which signs the owner in', async () => {
    const headers = new Headers()
    await panelSessions(SECRET).createSessionWeb?.(headers, { kind: 'owner', via: 'github:1' })
    const cookie = (headers.get('set-cookie') ?? '').split(';')[0] as string
    expect(cookie).toMatch(/^loopfactory_panel=/)
    expect(await ownerFromNodeRequest({ headers: { cookie } } as never, env)).toBe(true)
  })

  // What the token login's tests checked of its cookie, now of the only sign-in left (#1756).
  it('writes a cookie that is HttpOnly and lasts one week', async () => {
    const headers = new Headers()
    await panelSessions(SECRET).createSessionWeb?.(headers, { kind: 'owner', via: 'github:1' })
    expect(headers.get('set-cookie')).toMatch(/(^|;\s*)HttpOnly(;|$)/i)
    expect(headers.get('set-cookie')).toMatch(/(^|;\s*)Max-Age=604800(;|$)/i)
  })

  describe('in production', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('writes the cookie with Secure', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      // In production LoopZero refuses a secret that does not look generated.
      const secret = '3f9a1c7e5b2d8046af13ce97b5d20e8c4a6f1b3d9e7c5a20'
      const headers = new Headers()
      await panelSessions(secret).createSessionWeb?.(headers, { kind: 'owner', via: 'github:1' })
      expect(headers.get('set-cookie')).toMatch(/(^|;\s*)Secure(;|$)/i)
    })
  })

  it('refuses to write a session for a person the list no longer holds', async () => {
    const write = panelSessions(SECRET, NOBODY).createSessionWeb?.(new Headers(), {
      kind: 'member',
      person: 99,
      role: 'pm',
    })
    await expect(write).rejects.toThrow(/only its owner and the people on its list/)
  })
})

describe('the GitHub sign-in', () => {
  it('sends the browser to GitHub with the callback on the panel address and no sign-up', async () => {
    githubAnswersAs(OWNER_ID)
    const { location } = await signInWithGithub(env)
    expect(location.origin).toBe('https://github.com')
    expect(location.searchParams.get('client_id')).toBe('gh-client')
    expect(location.searchParams.get('redirect_uri')).toBe(
      'https://factory.example.com/api/panel/auth/github/callback',
    )
    expect(location.searchParams.get('allow_signup')).toBe('false')
  })

  it('signs the owner account in and lands on the panel', async () => {
    githubAnswersAs(OWNER_ID)
    const { end } = await signInWithGithub(env)
    expect(end.status).toBe(302)
    expect(end.headers.get('location')).toBe('/')
    const session = cookiesOf(end).find((c) => c.startsWith('loopfactory_panel='))
    expect(session).toBeDefined()
    expect(await ownerFromNodeRequest({ headers: { cookie: session } } as never, env)).toBe(true)
    // The account that proved the owner, by its numeric id, never the name GitHub shows.
    expect(await sessionFromNodeRequest({ headers: { cookie: session } } as never, env)).toEqual({
      owner: true,
      via: `github:${OWNER_ID}`,
    })
  })

  it('refuses any other account: back to the login page with the code, and no session cookie', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    githubAnswersAs(STRANGER_ID)
    const { end } = await signInWithGithub(env)
    expect(end.status).toBe(302)
    expect(end.headers.get('location')).toMatch(/^\/login\?error=github_/)
    const session = cookiesOf(end).find(
      (c) => c.startsWith('loopfactory_panel=') && c !== 'loopfactory_panel=',
    )
    expect(session).toBeUndefined()
  })

  it('signs a person on the list in with the role the list gives them, never as the owner', async () => {
    githubAnswersAs(PM_ID)
    const people = listOf({ [`github:${PM_ID}`]: { id: 3, role: 'pm' } })
    const { end } = await signInWithGithub(env, people)
    expect(end.headers.get('location')).toBe('/')
    const cookie = cookiesOf(end).find((c) => c.startsWith('loopfactory_panel='))
    const request = { headers: { cookie } } as never
    expect(await ownerFromNodeRequest(request, env)).toBe(false)
    const session = await sessionFromNodeRequest(request, env)
    expect(session).toEqual({ person: 3, role: 'pm' })
    expect(await subjectOfSession(session, people.byId)).toMatchObject({
      id: 'person:3',
      role: 'pm',
    })
    // Removed from the list: the same cookie is nobody at its next request.
    expect(await subjectOfSession(session, NOBODY.byId)).toBeNull()
  })

  it('signs a viewer in with the viewer role (#1238)', async () => {
    githubAnswersAs(PM_ID)
    const people = listOf({ [`github:${PM_ID}`]: { id: 4, role: 'viewer' } })
    const { end } = await signInWithGithub(env, people)
    const cookie = cookiesOf(end).find((c) => c.startsWith('loopfactory_panel='))
    const session = await sessionFromNodeRequest({ headers: { cookie } } as never, env)
    expect(session).toEqual({ person: 4, role: 'viewer' })
    expect(await subjectOfSession(session, people.byId)).toMatchObject({
      id: 'person:4',
      role: 'viewer',
    })
  })

  it('signs the owner in as the owner even when the list holds the account too', async () => {
    githubAnswersAs(OWNER_ID)
    const people = listOf({ [`github:${OWNER_ID}`]: { id: 3, role: 'requester' } })
    const { end } = await signInWithGithub(env, people)
    const cookie = cookiesOf(end).find((c) => c.startsWith('loopfactory_panel='))
    expect(await ownerFromNodeRequest({ headers: { cookie } } as never, env)).toBe(true)
  })

  it('refuses everyone but the owner when the list cannot be read, with no session cookie', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    githubAnswersAs(PM_ID)
    const broken: PeopleLookup = {
      byAccount: async () => {
        throw new Error('database down')
      },
      byId: async () => null,
    }
    const { end } = await signInWithGithub(env, broken)
    expect(end.headers.get('location')).toMatch(/^\/login\?error=github_/)
    expect(
      cookiesOf(end).some((c) => c.startsWith('loopfactory_panel=') && c !== 'loopfactory_panel='),
    ).toBe(false)
  })

  it('refuses a callback whose state does not match the one it started with', async () => {
    githubAnswersAs(OWNER_ID)
    const start = await startSignIn(
      'github',
      new Request('https://factory.example.com/api/panel/auth/github/start'),
      env,
    )
    const forged = new Request(
      'https://factory.example.com/api/panel/auth/github/callback?code=the-code&state=forged',
      { headers: { cookie: cookiesOf(start).join('; ') } },
    )
    const end = await finishSignIn('github', forged, env)
    expect(end.headers.get('location')).toMatch(/^\/login\?error=github_/)
    expect(
      cookiesOf(end).some((c) => c.startsWith('loopfactory_panel=') && c !== 'loopfactory_panel='),
    ).toBe(false)
  })

  it('sends a provider that is not configured to the login page instead of GitHub', async () => {
    const start = await startSignIn(
      'github',
      new Request('https://factory.example.com/api/panel/auth/github/start'),
      { ...env, FACTORY_GITHUB_OAUTH_CLIENT_SECRET: '' },
    )
    expect(start.headers.get('location')).toBe(
      'https://factory.example.com/login?error=github_not_configured',
    )
  })
})

const GOOGLE_BASE = 'http://127.0.0.1:4555'
const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 })
const JWK = { ...KEYS.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A Google ID token for the address, signed with the key the fake JWKS serves. */
function idToken(email: string, verified: boolean, nonce: string) {
  const now = Math.floor(Date.now() / 1000)
  const head = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64({
    iss: GOOGLE_BASE,
    aud: env.FACTORY_GOOGLE_OAUTH_CLIENT_ID,
    sub: `sub-${email}`,
    email,
    email_verified: verified,
    iat: now,
    exp: now + 600,
    nonce,
  })}`
  const signature = createSign('RSA-SHA256')
    .update(head)
    .sign(KEYS.privateKey)
    .toString('base64url')
  return `${head}.${signature}`
}

/** Google's whole round trip, answered for the address, as a browser makes it. */
async function signInWithGoogle(
  e: NodeJS.ProcessEnv,
  people: PeopleLookup,
  email: string,
  verified = true,
) {
  vi.stubEnv('MOCK_GOOGLE_OIDC_BASE_URL', GOOGLE_BASE)
  let nonce = ''
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith('/.well-known/openid-configuration'))
        return Response.json({
          issuer: GOOGLE_BASE,
          authorization_endpoint: `${GOOGLE_BASE}/auth`,
          token_endpoint: `${GOOGLE_BASE}/token`,
          jwks_uri: `${GOOGLE_BASE}/jwks`,
        })
      if (url.endsWith('/token'))
        return Response.json({ access_token: 'at', id_token: idToken(email, verified, nonce) })
      if (url.endsWith('/jwks')) return Response.json({ keys: [JWK] })
      return new Response('unexpected', { status: 500 })
    }),
  )
  const start = await startSignIn(
    'google',
    new Request('https://factory.example.com/api/panel/auth/google/start'),
    e,
  )
  const location = new URL(start.headers.get('location') ?? '')
  nonce = location.searchParams.get('nonce') ?? ''
  const state = location.searchParams.get('state') ?? ''
  const callback = new Request(
    `https://factory.example.com/api/panel/auth/google/callback?code=c&state=${state}`,
    { headers: { cookie: cookiesOf(start).join('; ') } },
  )
  const end = await finishSignIn('google', callback, e, people)
  const cookie = cookiesOf(end).find(
    (c) => c.startsWith('loopfactory_panel=') && c !== 'loopfactory_panel=',
  )
  return { end, cookie }
}

describe('the Google sign-in (#1192)', () => {
  const githubOwnerOnly = { ...env, FACTORY_OWNER_GOOGLE_EMAILS: '' }
  const REQUESTER = listOf({ 'google:ana@example.com': { id: 8, role: 'requester' } })
  afterEach(() => vi.unstubAllEnvs())

  it('signs a listed, verified address in as its role when the owner has only GitHub', async () => {
    const { end, cookie } = await signInWithGoogle(githubOwnerOnly, REQUESTER, 'Ana@Example.com')
    expect(end.headers.get('location')).toBe('/')
    expect(await sessionFromNodeRequest({ headers: { cookie } } as never, env)).toEqual({
      person: 8,
      role: 'requester',
    })
  })

  it('signs a listed address in when only the token proves the owner', async () => {
    const tokenOnly = { ...env, FACTORY_OWNER_GITHUB_IDS: '', FACTORY_OWNER_GOOGLE_EMAILS: '' }
    const { cookie } = await signInWithGoogle(tokenOnly, REQUESTER, 'ana@example.com')
    expect(await sessionFromNodeRequest({ headers: { cookie } } as never, env)).toEqual({
      person: 8,
      role: 'requester',
    })
  })

  it('refuses an address on no list with the google error and no session cookie', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { end, cookie } = await signInWithGoogle(githubOwnerOnly, REQUESTER, 'eve@example.com')
    expect(end.headers.get('location')).toBe('/login?error=google_not_allowed')
    expect(cookie).toBeUndefined()
  })

  it('refuses a listed address Google did not verify, with no session cookie', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { end, cookie } = await signInWithGoogle(env, REQUESTER, 'ana@example.com', false)
    expect(end.headers.get('location')).toMatch(/^\/login\?error=google_/)
    expect(cookie).toBeUndefined()
  })

  it('signs the owner address in as the owner, recorded by the address', async () => {
    const { cookie } = await signInWithGoogle(env, REQUESTER, 'OWNER@example.com')
    expect(await sessionFromNodeRequest({ headers: { cookie } } as never, env)).toEqual({
      owner: true,
      via: 'google:owner@example.com',
    })
  })
})

describe('the GitHub sign-in of a person when the owner has only Google (#1192)', () => {
  it('signs a listed GitHub account in as its role', async () => {
    githubAnswersAs(PM_ID)
    const people = listOf({ [`github:${PM_ID}`]: { id: 3, role: 'pm' } })
    const { end } = await signInWithGithub({ ...env, FACTORY_OWNER_GITHUB_IDS: '' }, people)
    const cookie = cookiesOf(end).find((c) => c.startsWith('loopfactory_panel='))
    expect(await sessionFromNodeRequest({ headers: { cookie } } as never, env)).toEqual({
      person: 3,
      role: 'pm',
    })
  })
})
