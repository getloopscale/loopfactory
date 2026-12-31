import { describe, expect, it, vi } from 'vitest'

import { TrustRateLimited } from './client'
import {
  ENFORCEMENT_JOB,
  enforcementEvent,
  enforcementEventSchema,
  queueEnforcement,
  sendEnforcement,
  type EnqueueEnforcement,
} from './enforcement'

const ON = {
  FACTORY_TRUST_BASE_URL: 'http://127.0.0.1:1/v1/trust',
  FACTORY_TRUST_TOKEN: 'loopscale_live_s3cr3tvalue0123456789',
}
const AT = new Date('2026-12-31T10:00:00.000Z')

describe('enforcementEvent', () => {
  it('is the shape the service reads: kind, policy, task or session, a key and a time', () => {
    expect(enforcementEvent('redact_secrets', { taskId: 3 }, '3/8', AT)).toEqual({
      idempotencyKey: 'redact_secrets/3/8',
      kind: 'rewrite',
      policy: 'redact_secrets',
      source: 'loopfactory',
      taskId: 3,
      occurredAt: '2026-12-31T10:00:00.000Z',
    })
    const block = enforcementEvent('only_tools', { sessionId: 'run-1' }, 'run-1/t', AT)
    expect(block).toMatchObject({ kind: 'block', sessionId: 'run-1' })
    expect(enforcementEventSchema.parse(block)).toEqual(block)
  })
})

describe('queueEnforcement', () => {
  const event = enforcementEvent('public_text', { taskId: 5 }, 'question/2', AT)

  it('queues the job under the event key when the trust layer is on', async () => {
    const enqueue = vi.fn<EnqueueEnforcement>(async () => 'job-1')
    expect(await queueEnforcement(event, ON, enqueue)).toBe(true)
    expect(enqueue).toHaveBeenCalledWith({
      name: ENFORCEMENT_JOB,
      input: event,
      idempotencyKey: 'public_text/question/2',
    })
  })

  it('queues nothing when the trust layer is off or misconfigured', async () => {
    const enqueue = vi.fn<EnqueueEnforcement>(async () => 'job-1')
    expect(await queueEnforcement(event, {}, enqueue)).toBe(false)
    expect(
      await queueEnforcement(
        event,
        { ...ON, FACTORY_TRUST_BASE_URL: 'https://x.example/' },
        enqueue,
      ),
    ).toBe(false)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('never throws when the queue cannot take it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const enqueue = vi.fn<EnqueueEnforcement>(async () => {
      throw new Error('database down')
    })
    expect(await queueEnforcement(event, ON, enqueue)).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})

describe('sendEnforcement', () => {
  const event = enforcementEvent('overlay_gate', { sessionId: 'overlay-adjustment/4' }, 'x', AT)

  it('posts the event as its JSON body', async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ ok: true }, { status: 201 }))
    expect(await sendEnforcement(event, { env: ON, send })).toBe(true)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:1/v1/trust/enforcement-events')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual(event)
  })

  it('sends nothing once the trust layer is off', async () => {
    const send = vi.fn<typeof fetch>()
    expect(await sendEnforcement(event, { env: {}, send })).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('throws the rate limit, for the job to wait', async () => {
    const send = vi.fn<typeof fetch>(
      async () => new Response('{}', { status: 429, headers: { 'retry-after': '3' } }),
    )
    await expect(sendEnforcement(event, { env: ON, send })).rejects.toBeInstanceOf(TrustRateLimited)
  })
})
