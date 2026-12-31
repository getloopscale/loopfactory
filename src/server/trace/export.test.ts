import { describe, expect, it, vi } from 'vitest'

import { exportTrace, tagTrace, TraceRejectedError } from './export'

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

  const answering = (body: unknown) =>
    vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify(body) })
  const env = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: 't' }

  it('throws on a partial success that rejected spans, naming the count and the message', async () => {
    const send = answering({
      partialSuccess: { rejectedSpans: 2, errorMessage: 'span 3 has no trace id' },
    })
    const refusal = exportTrace({}, env, send as never)
    await expect(refusal).rejects.toBeInstanceOf(TraceRejectedError)
    await expect(refusal).rejects.toThrow(/rejected 2 span.*span 3 has no trace id/)
  })

  it('reads a count written as a string and the snake_case form', async () => {
    const send = answering({ partial_success: { rejected_spans: '2', error_message: 'bad' } })
    await expect(exportTrace({}, env, send as never)).rejects.toThrow(/rejected 2 span.*bad/)
  })

  it('keeps a 200 without partial success as sent', async () => {
    expect(await exportTrace({}, env, answering({}) as never)).toBe(true)
  })

  it('keeps a 200 with zero rejected spans as sent', async () => {
    const send = answering({ partialSuccess: { rejectedSpans: 0, errorMessage: '' } })
    expect(await exportTrace({}, env, send as never)).toBe(true)
  })

  it('keeps a 200 whose body is not JSON as sent', async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' })
    expect(await exportTrace({}, env, send as never)).toBe(true)
  })
})

describe('tagTrace', () => {
  it('sends nothing without a base or without tags', async () => {
    const send = vi.fn()
    expect(await tagTrace('abc', ['reverted'], {}, send as never)).toBe(false)
    expect(await tagTrace('abc', [], { FACTORY_TRACE_BASE_URL: BASE }, send as never)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it("posts each tag on its own as `{tag}` to the trace's tags route, with the bearer key", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    const env = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: 't' }
    expect(await tagTrace('abc', ['outcome:released', 'config:abcdef1'], env, send as never)).toBe(
      true,
    )
    expect(send).toHaveBeenCalledTimes(2)
    for (const [url, init] of send.mock.calls) {
      expect(url).toBe(`${BASE}/traces/abc/tags`)
      expect(init.method).toBe('POST')
      expect(init.headers.authorization).toBe('Bearer t')
    }
    expect(send.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
      { tag: 'outcome:released' },
      { tag: 'config:abcdef1' },
    ])
  })

  it('throws on a refusal so the queue retries', async () => {
    const send = vi.fn().mockResolvedValue({ ok: false, status: 404 })
    await expect(
      tagTrace('abc', ['reverted'], { FACTORY_TRACE_BASE_URL: BASE }, send as never),
    ).rejects.toThrow('404')
  })
})
