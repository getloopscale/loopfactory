import { describe, expect, it, vi } from 'vitest'

import { exportTrace, tagTrace } from './export'

const BASE = 'https://app.staging.getloopscale.com/v1/lens'

describe('exportTrace', () => {
  it('sends nothing without a base', async () => {
    const send = vi.fn()
    expect(await exportTrace({}, {}, send as never)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('refuses a clear-text public base before sending anything', async () => {
    const send = vi.fn()
    const env = { FACTORY_TRACE_BASE_URL: 'http://example.com/v1/lens', FACTORY_TRACE_TOKEN: 't' }
    await expect(exportTrace({}, env, send as never)).rejects.toThrow('FACTORY_TRACE_BASE_URL')
    expect(send).not.toHaveBeenCalled()
  })

  it('posts the JSON to the traces route under the base, with the bearer key', async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    const env = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: 't' }
    expect(await exportTrace({ a: 1 }, env, send as never)).toBe(true)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe(`${BASE}/traces`)
    expect(init.method).toBe('POST')
    expect(init.headers.authorization).toBe('Bearer t')
    expect(init.body).toBe('{"a":1}')
  })

  it('throws on a refusal so the queue retries', async () => {
    const send = vi.fn().mockResolvedValue({ ok: false, status: 500 })
    await expect(exportTrace({}, { FACTORY_TRACE_BASE_URL: BASE }, send as never)).rejects.toThrow(
      '500',
    )
  })
})

describe('tagTrace', () => {
  it('sends nothing without a base or without tags', async () => {
    const send = vi.fn()
    expect(await tagTrace('abc', ['reverted'], {}, send as never)).toBe(false)
    expect(await tagTrace('abc', [], { FACTORY_TRACE_BASE_URL: BASE }, send as never)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it("posts the tags to the trace's tags route under the base, with the bearer key", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    const env = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: 't' }
    expect(await tagTrace('abc', ['outcome:released', 'config:abcdef1'], env, send as never)).toBe(
      true,
    )
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe(`${BASE}/traces/abc/tags`)
    expect(init.method).toBe('POST')
    expect(init.headers.authorization).toBe('Bearer t')
    expect(JSON.parse(init.body)).toEqual({ tags: ['outcome:released', 'config:abcdef1'] })
  })

  it('throws on a refusal so the queue retries', async () => {
    const send = vi.fn().mockResolvedValue({ ok: false, status: 404 })
    await expect(
      tagTrace('abc', ['reverted'], { FACTORY_TRACE_BASE_URL: BASE }, send as never),
    ).rejects.toThrow('404')
  })
})
