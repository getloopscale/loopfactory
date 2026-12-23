import { describe, expect, it, vi } from 'vitest'

vi.mock('../../factory/deps', () => ({ githubAppFromEnv: () => ({ owner: async () => 'paulo' }) }))
vi.mock('../../db', () => ({ getDb: () => ({}) }))
vi.mock('../../panel/language', () => ({ readLanguage: async () => 'en' }))

import { GET } from './me'

type Handler = (input: unknown) => Promise<unknown>
const ask = (subject: unknown) =>
  (GET as unknown as { handler: Handler }).handler({ ctx: subject ? { subject } : {} })

describe('GET /api/panel/me', () => {
  it('names the owner', async () => {
    expect(await ask({ id: 'owner', role: 'owner' })).toEqual({
      owner: true,
      name: 'paulo',
      language: 'en',
      pushAs: 'owner',
    })
  })

  it('says a person on the list is signed in, with their role and nothing of the owner (#1192)', async () => {
    expect(await ask({ id: 'person:3', role: 'pm', person: 3 })).toEqual({
      owner: false,
      role: 'pm',
      pushAs: 'person:3',
    })
  })

  it('says an anonymous visitor is nobody', async () => {
    expect(await ask(null)).toEqual({ owner: false })
  })
})
