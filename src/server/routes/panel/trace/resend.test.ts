import { executeWebRequest } from 'loopzero/server/http'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../db', () => ({ getDb: vi.fn(), getPool: vi.fn() }))

const { resendTrace } = vi.hoisted(() => ({
  resendTrace: vi.fn(async () => ({ passes: 2, outcomes: 1, verdicts: 1, truths: 0 })),
}))
vi.mock('../../../trace/resend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../trace/resend')>()),
  dbResendStore: () => ({}),
  resendTrace,
}))

import * as routes from './resend'

const DAY = 86_400_000
const to = new Date('2026-12-29T00:00:00Z')
const period = (days: number) => ({
  from: new Date(to.getTime() - days * DAY).toISOString(),
  to: to.toISOString(),
})

const request = (id: string | undefined, body: unknown) =>
  executeWebRequest(
    new Request('http://localhost/api/panel/trace/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body: JSON.stringify(body),
    }),
    routes,
    {
      middleware: [
        async (_request, context, next) => {
          if (id) context.subject = { id }
          return next()
        },
      ],
    },
  )

afterEach(() => {
  vi.unstubAllEnvs()
  resendTrace.mockClear()
})

describe('POST /api/panel/trace/resend (#1748)', () => {
  it('refuses a caller who is not the owner', async () => {
    vi.stubEnv('FACTORY_TRACE_BASE_URL', 'https://console.example.com/v1/lens')
    for (const id of [undefined, 'person:9']) {
      expect((await request(id, period(30))).status).toBe(403)
    }
    expect(resendTrace).not.toHaveBeenCalled()
  })

  it('answers 400 for a period longer than CANDIDATE_DAYS', async () => {
    vi.stubEnv('FACTORY_TRACE_BASE_URL', 'https://console.example.com/v1/lens')
    expect((await request('owner', period(31))).status).toBe(400)
    expect(resendTrace).not.toHaveBeenCalled()
  })

  it('answers 409 with tracing off', async () => {
    vi.stubEnv('FACTORY_TRACE_BASE_URL', '')
    vi.stubEnv('FACTORY_TRACE_ENDPOINT', '')
    const response = await request('owner', period(30))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'tracing_off' })
    expect(resendTrace).not.toHaveBeenCalled()
  })

  it('resends to the destination of the base and answers what it queued', async () => {
    vi.stubEnv('FACTORY_TRACE_BASE_URL', 'https://console.example.com/v1/lens')
    const response = await request('owner', period(30))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ passes: 2, outcomes: 1, verdicts: 1, truths: 0 })
    expect(resendTrace).toHaveBeenCalledWith({}, 'console.example.com', {
      from: new Date(period(30).from),
      to,
    })
  })
})
