import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../factory/deps', () => ({ githubAppFromEnv: () => ({ owner: async () => 'paulo' }) }))
vi.mock('../../db', () => ({ getDb: () => ({}) }))
vi.mock('../../panel/language', () => ({ readLanguage: async () => 'en' }))

vi.mock('../../push/store', () => ({ sessionBindings: vi.fn() }))

import { sessionBindings } from '../../push/store'
import { GET } from './me'

type Handler = (input: unknown) => Promise<unknown>
const ask = (subject: unknown) =>
  (GET as unknown as { handler: Handler }).handler({ ctx: subject ? { subject } : {} })

describe('GET /api/panel/me', () => {
  beforeEach(() => {
    vi.mocked(sessionBindings).mockReset()
  })

  it('names the owner and includes only owner bindings', async () => {
    const pushBindings = [{ id: 7, allRequests: false }]
    vi.mocked(sessionBindings).mockResolvedValue(pushBindings)
    expect(await ask({ id: 'owner', role: 'owner' })).toEqual({
      owner: true,
      name: 'paulo',
      language: 'en',
      pushBindings,
    })
    expect(sessionBindings).toHaveBeenCalledWith(expect.anything(), null, false)
  })

  it('says a person on the list is signed in, with their role and nothing of the owner (#1192)', async () => {
    const pushBindings = [{ id: 8, allRequests: true }]
    vi.mocked(sessionBindings).mockResolvedValue(pushBindings)
    expect(await ask({ id: 'person:3', role: 'pm', person: 3 })).toEqual({
      owner: false,
      role: 'pm',
      pushBindings,
    })
    expect(sessionBindings).toHaveBeenCalledWith(expect.anything(), 3, true)
  })

  it('keeps the session but authorizes no notifications if the lookup fails', async () => {
    vi.mocked(sessionBindings).mockRejectedValue(new Error('database unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await ask({ id: 'person:4', role: 'requester', person: 4 })).toEqual({
        owner: false,
        role: 'requester',
        pushBindings: [],
      })
      expect(sessionBindings).toHaveBeenCalledWith(expect.anything(), 4, false)
    } finally {
      warn.mockRestore()
    }
  })

  it('says an anonymous visitor is nobody', async () => {
    expect(await ask(null)).toEqual({ owner: false })
    expect(sessionBindings).not.toHaveBeenCalled()
  })
})
