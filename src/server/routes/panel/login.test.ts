import { afterEach, describe, expect, it, vi } from 'vitest'

import { GET, POST } from './login'

type Handler = (ctx: unknown) => Promise<Response>
const call = (token: string, forwardedFor: string) =>
  (POST as unknown as { handler: Handler }).handler({
    body: { token },
    request: new Request('http://localhost:3000/api/panel/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': forwardedFor },
    }),
  })

const TOKEN = 't'.repeat(40)

afterEach(() => vi.unstubAllEnvs())

describe('POST /api/panel/login', () => {
  it('does not let a changing X-Forwarded-For skip the limit, and the right token still signs in', async () => {
    vi.stubEnv('FACTORY_PANEL_TOKEN', TOKEN)
    vi.stubEnv('FACTORY_PANEL_SECRET', 's'.repeat(40))
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) statuses.push((await call('wrong', `10.0.0.${i}`)).status)
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
    const right = await call(TOKEN, '10.0.0.99')
    expect(right.status).toBe(200)
    expect(right.headers.get('set-cookie')).toMatch(/^loopfactory_panel=/)
  })
})

describe('GET /api/panel/login', () => {
  const status = async () =>
    (await (GET as unknown as { handler: Handler }).handler({})) as unknown as {
      configured: boolean
      providers: string[]
    }

  it('says sign-in is not configured when the token or the secret is missing', async () => {
    vi.stubEnv('FACTORY_PANEL_URL', '')
    vi.stubEnv('FACTORY_PANEL_TOKEN', '')
    vi.stubEnv('FACTORY_PANEL_SECRET', '')
    expect(await status()).toEqual({ configured: false, providers: [] })
    vi.stubEnv('FACTORY_PANEL_TOKEN', TOKEN)
    expect(await status()).toEqual({ configured: false, providers: [] })
  })

  it('says it is configured and answers neither credential', async () => {
    vi.stubEnv('FACTORY_PANEL_TOKEN', TOKEN)
    vi.stubEnv('FACTORY_PANEL_SECRET', 's'.repeat(40))
    vi.stubEnv('FACTORY_PANEL_URL', '')
    const answer = await status()
    expect(answer).toEqual({ configured: true, providers: [] })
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
    expect(answer.providers).toEqual(['github'])
    expect(JSON.stringify(answer)).not.toContain('gh-client-secret-value')
  })
})
