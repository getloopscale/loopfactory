import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { loadConversation, sendTrustConversation, releaseSent } = vi.hoisted(() => ({
  loadConversation: vi.fn(),
  sendTrustConversation: vi.fn(),
  releaseSent: vi.fn(async () => {}),
}))

vi.mock('../db', () => ({ getDb: () => ({}), getPool: vi.fn() }))
vi.mock('../trace/sent-store', () => ({ releaseSent }))
vi.mock('../trust/conversations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../trust/conversations')>()),
  loadConversation,
}))
vi.mock('../trust/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../trust/client')>()),
  sendTrustConversation,
}))

import { TrustRateLimited, TrustUnreached } from '../trust/client'
import { trustDestination } from '../trust/contract'
import job from './send-conversation'

const input = { source: 'pass', id: '11', key: 'trust-pass-11' } as const
const CONVERSATION = {
  id: 'loopfactory:pass:11',
  channel: 'agent-pass',
  startedAt: '2026-12-30T10:00:00.000Z',
  endedAt: '2026-12-30T10:09:00.000Z',
  metadata: { source: 'pass' },
  messages: [{ role: 'assistant', content: 'done' }],
}
const run = () => job.handler({ input } as never)

beforeEach(() => {
  vi.stubEnv('FACTORY_TRUST_BASE_URL', 'https://app.getloopscale.com/v1/trust')
  vi.stubEnv('FACTORY_TRUST_TOKEN', 'loopscale_live_s3cr3tvalue0123456789')
  loadConversation.mockResolvedValue(CONVERSATION)
  sendTrustConversation.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('the send-conversation job (#1959)', () => {
  it('sends the conversation it loads, and keeps it recorded as sent', async () => {
    await run()
    expect(loadConversation).toHaveBeenCalledWith({}, input)
    expect(sendTrustConversation).toHaveBeenCalledWith(CONVERSATION)
    expect(releaseSent).not.toHaveBeenCalled()
  })

  it('sends nothing for a conversation that is gone', async () => {
    loadConversation.mockResolvedValue(undefined)
    await run()
    expect(sendTrustConversation).not.toHaveBeenCalled()
  })

  it('gives back the record on a rate limit or an outage, so the next sweep sends it again', async () => {
    for (const error of [
      new TrustRateLimited(429, 1000),
      new TrustUnreached('not answered'),
      new TrustUnreached('answered 503', 503),
    ]) {
      releaseSent.mockClear()
      sendTrustConversation.mockRejectedValueOnce(error)
      await run()
      expect(releaseSent).toHaveBeenCalledWith({}, trustDestination(), ['trust-pass-11'])
    }
  })

  it('keeps the record when the trust layer refuses the conversation itself', async () => {
    sendTrustConversation.mockRejectedValueOnce(new TrustUnreached('answered 400', 400, 'INVALID'))
    await run()
    expect(releaseSent).not.toHaveBeenCalled()
  })
})
