import { afterEach, describe, expect, it, vi } from 'vitest'

import { enabledProviders, finishSignIn, ownerAccounts, panelSessions, startSignIn } from './oauth'
import { ownerFromNodeRequest } from './session'

const SECRET = 's'.repeat(40)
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
async function signInWithGithub(e: NodeJS.ProcessEnv) {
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
  return { start, location, end: await finishSignIn('github', callback, e) }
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

  it('hides a provider with no owner account of its kind, since it would refuse everyone', () => {
    expect(enabledProviders({ ...env, FACTORY_OWNER_GOOGLE_EMAILS: '' })).toEqual(['github'])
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
  it('writes the same cookie the token login writes, which signs the owner in', async () => {
    const headers = new Headers()
    await panelSessions(SECRET).createSessionWeb?.(headers, { kind: 'owner' })
    const cookie = (headers.get('set-cookie') ?? '').split(';')[0] as string
    expect(cookie).toMatch(/^aifactory_panel=/)
    expect(await ownerFromNodeRequest({ headers: { cookie } } as never, env)).toBe(true)
  })

  it('refuses to write a session for anyone but the owner', async () => {
    const write = panelSessions(SECRET).createSessionWeb?.(new Headers(), {
      kind: 'member',
      memberId: 'm',
    })
    await expect(write).rejects.toThrow(/only its owner/)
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
    const session = cookiesOf(end).find((c) => c.startsWith('aifactory_panel='))
    expect(session).toBeDefined()
    expect(await ownerFromNodeRequest({ headers: { cookie: session } } as never, env)).toBe(true)
  })

  it('refuses any other account: back to the login page with the code, and no session cookie', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    githubAnswersAs(STRANGER_ID)
    const { end } = await signInWithGithub(env)
    expect(end.status).toBe(302)
    expect(end.headers.get('location')).toMatch(/^\/login\?error=github_/)
    const session = cookiesOf(end).find(
      (c) => c.startsWith('aifactory_panel=') && c !== 'aifactory_panel=',
    )
    expect(session).toBeUndefined()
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
      cookiesOf(end).some((c) => c.startsWith('aifactory_panel=') && c !== 'aifactory_panel='),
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
