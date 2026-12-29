import { executeWebRequest } from 'loopzero/server/http'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as routes from './login'
import { GET, TOKEN_LOGIN_REMOVED } from './login'

const TOKEN = 't'.repeat(40)

const post = (body: unknown) =>
  executeWebRequest(
    new Request('http://localhost/api/panel/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body: JSON.stringify(body),
    }),
    routes,
  )

afterEach(() => vi.unstubAllEnvs())

describe('POST /api/panel/login (#1756)', () => {
  it('answers 401 to the old token value and creates no session', async () => {
    vi.stubEnv('FACTORY_PANEL_TOKEN', TOKEN)
    vi.stubEnv('FACTORY_PANEL_SECRET', 's'.repeat(40))
    const response = await post({ token: TOKEN })
    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await response.json()).toEqual({ error: 'login_refused', message: TOKEN_LOGIN_REMOVED })
  })

  it('answers 401 to any other value too, and never echoes it', async () => {
    const response = await post({ token: 'guess-value' })
    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await response.text()).not.toContain('guess-value')
  })
})

describe('GET /api/panel/login', () => {
  const status = async () =>
    (await (GET as unknown as { handler: (ctx: unknown) => Promise<unknown> }).handler({})) as {
      configured: boolean
      providers: string[]
    }

  it('says sign-in is not configured without an account provider, whatever the token', async () => {
    vi.stubEnv('FACTORY_PANEL_URL', '')
    vi.stubEnv('FACTORY_PANEL_TOKEN', TOKEN)
    vi.stubEnv('FACTORY_PANEL_SECRET', 's'.repeat(40))
    const answer = await status()
    expect(answer).toEqual({ configured: false, providers: [] })
    expect(JSON.stringify(answer)).not.toContain(TOKEN)
  })

  it('names the providers it offers and none of their credentials', async () => {
    vi.stubEnv('FACTORY_PANEL_SECRET', 's'.repeat(40))
    vi.stubEnv('FACTORY_PANEL_URL', 'https://factory.example.com')
    vi.stubEnv('FACTORY_OWNER_GITHUB_IDS', '6766298')
    vi.stubEnv('FACTORY_OWNER_GOOGLE_EMAILS', '')
    vi.stubEnv('FACTORY_GITHUB_OAUTH_CLIENT_ID', 'gh-client')
    vi.stubEnv('FACTORY_GITHUB_OAUTH_CLIENT_SECRET', 'gh-client-secret-value')
    const answer = await status()
    expect(answer).toEqual({ configured: true, providers: ['github'] })
    expect(JSON.stringify(answer)).not.toContain('gh-client-secret-value')
  })
})
