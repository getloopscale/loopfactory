import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { KEY_PROVIDERS } from '../../shared/panel'
import { providerKey, saveKey } from '../factory/provider-keys'
import { changeAccount } from './provider-account'
import { checkProviderKey } from './setup-probes'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'change-'))
  vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
  vi.stubEnv('VERCEL_TEAM_ID', 'team')
  vi.stubEnv('VERCEL_PROJECT_ID', 'project')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true })
})

it.each(KEY_PROVIDERS)(
  'preserves the active %s key when refused or unreachable',
  async (provider) => {
    saveKey(provider, 'previous')
    const key = 'private-candidate'
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ask = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).not.toContain(key)
      expect(JSON.stringify(init.headers)).toContain(key)
      if (provider === 'e2b') expect(url).toContain('/v2/sandboxes')
      if (provider === 'vercel') expect(url).toContain('/projects/project?teamId=team')
      return Response.json({ error: { message: 'Rejected ' + key } }, { status: 403 })
    })
    vi.stubGlobal('fetch', ask)
    const result = await changeAccount(provider, key, {} as never)
    expect(result).toEqual({ state: 'refused', status: 403, said: 'Rejected [key]' })
    ask.mockRejectedValueOnce(new Error(key))
    expect(await changeAccount(provider, key, {} as never)).toEqual({ state: 'unavailable' })
    expect(providerKey(provider)).toBe('previous')
    expect(JSON.stringify([result, log.mock.calls, error.mock.calls])).not.toContain(key)
  },
)

const replies = {
  e2b: [{ sandboxID: 's123' }],
  vercel: { id: 'project', accountId: 'team' },
  anthropic: { data: [{ type: 'model', id: 'claude' }], has_more: false },
  openai: { object: 'list', data: [{ object: 'model', id: 'gpt' }] },
  openrouter: { data: { label: 'factory', usage: 0 } },
}
it.each(KEY_PROVIDERS)(
  'requires a recognizable %s confirmation before changing accounts',
  async (provider) => {
    saveKey(provider, 'previous')
    const ask = vi.fn(async () => Response.json(replies[provider]))
    vi.stubGlobal('fetch', ask)
    expect(await checkProviderKey(provider, 'candidate')).toEqual({ state: 'accepted' })
    for (const response of [
      new Response(null, { status: 204 }),
      new Response('<html>login</html>'),
      new Response('{'),
      Response.json({ data: {} }),
      Response.json({ data: [{}] }),
      Response.json([{}]),
      Response.json({ id: 'other', accountId: 'team' }),
      Response.json({ id: 'project', accountId: 'other' }),
    ]) {
      ask.mockResolvedValueOnce(response)
      expect(await changeAccount(provider, 'candidate', {} as never)).toEqual({
        state: 'unavailable',
      })
      expect(providerKey(provider)).toBe('previous')
    }
  },
)
