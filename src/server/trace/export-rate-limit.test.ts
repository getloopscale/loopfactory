import { describe, expect, it, vi } from 'vitest'

import { exportTrace, tagTrace } from './export'
import { DEFAULT_RETRY_AFTER_MS, TraceRateLimited } from './rate-limit'

// What `exportTrace` and `tagTrace` throw when the Console refuses for its rate limit (#1906).
const BASE = 'https://app.staging.getloopscale.com/v1/lens'

const answer = (status: number, retryAfter?: string) =>
  vi.fn().mockResolvedValue({
    ok: false,
    status,
    headers: new Headers(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
  })

const refusal = (send: unknown) =>
  exportTrace({}, { FACTORY_TRACE_BASE_URL: BASE }, send as never).catch((e: unknown) => e)

describe('exportTrace under the rate limit', () => {
  it('a 429 with Retry-After is a rate limit, not a failure', async () => {
    const error = await refusal(answer(429, '30'))
    expect(error).toBeInstanceOf(TraceRateLimited)
    expect((error as TraceRateLimited).retryAfterMs).toBe(30_000)
    expect((error as TraceRateLimited).message).toBe('the trace endpoint answered 429')
  })

  it('a 429 with no Retry-After waits the default', async () => {
    const error = await refusal(answer(429))
    expect((error as TraceRateLimited).retryAfterMs).toBe(DEFAULT_RETRY_AFTER_MS)
  })

  it('a 503 with Retry-After waits too', async () => {
    const error = await refusal(answer(503, '12'))
    expect(error).toBeInstanceOf(TraceRateLimited)
    expect((error as TraceRateLimited).retryAfterMs).toBe(12_000)
  })

  it('a 503 without Retry-After, or a 500 with one, is a failure the queue retries', async () => {
    for (const send of [answer(503), answer(500, '30')]) {
      const error = await refusal(send)
      expect(error).not.toBeInstanceOf(TraceRateLimited)
      expect((error as Error).message).toMatch(/the trace endpoint answered 50[03]/)
    }
  })
})

describe('tagTrace under the rate limit', () => {
  it('a 429 with Retry-After is a rate limit, not a failure', async () => {
    const error = await tagTrace(
      'abc',
      ['reverted'],
      { FACTORY_TRACE_BASE_URL: BASE },
      answer(429, '30') as never,
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TraceRateLimited)
    expect((error as TraceRateLimited).retryAfterMs).toBe(30_000)
  })
})
