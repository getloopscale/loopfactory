import { describe, expect, it, vi } from 'vitest'

import { AnnotationRateLimited, annotationOf, HUMAN_ANNOTATOR, sendAnnotation } from './annotation'
import { LoopTraceRateLimited } from './evaluators'
import { TraceDeleteKeyMissing } from './contract'
import { spanIdOf, traceIdOf } from './spans'

const BASE = 'https://app.staging.getloopscale.com/v1/lens'
const env = {
  FACTORY_TRACE_BASE_URL: BASE,
  FACTORY_TRACE_TOKEN: 't',
  FACTORY_TRACE_DELETE_TOKEN: 'd',
}

describe("a person's label as a human annotation (#1890)", () => {
  it("is a HUMAN annotation named for the scorer's truth on the pass's root span", () => {
    expect(annotationOf(7, 'efficiency', 'efficient')).toEqual({
      traceId: traceIdOf(7),
      body: {
        spanId: spanIdOf(7, 'root'),
        name: 'truth_efficiency',
        annotatorKind: HUMAN_ANNOTATOR,
        label: 'efficient',
      },
      remove: false,
    })
    expect(HUMAN_ANNOTATOR).toBe('HUMAN')
  })

  it('a removed label is the same key with no label, to delete', () => {
    expect(annotationOf(7, 'task_compliance', null)).toEqual({
      traceId: traceIdOf(7),
      body: { spanId: spanIdOf(7, 'root'), name: 'truth_task_compliance', annotatorKind: 'HUMAN' },
      remove: true,
    })
  })

  it('sends nothing without a base', async () => {
    const send = vi.fn()
    expect(await sendAnnotation(annotationOf(7, 'efficiency', 'efficient'), {}, send)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it("posts a label to the trace's annotations under the base, with the bearer key", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    expect(
      await sendAnnotation(annotationOf(7, 'efficiency', 'efficient'), env, send as never),
    ).toBe(true)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe(`${BASE}/traces/${traceIdOf(7)}/annotations`)
    expect(init.method).toBe('POST')
    expect(init.headers.authorization).toBe('Bearer t')
    expect(JSON.parse(init.body)).toEqual({
      spanId: spanIdOf(7, 'root'),
      name: 'truth_efficiency',
      annotatorKind: 'HUMAN',
      label: 'efficient',
    })
  })

  it('deletes a removed label with its key in the query and no body, and a 404 means it is gone already', async () => {
    const send = vi.fn().mockResolvedValue({ ok: false, status: 404 })
    expect(await sendAnnotation(annotationOf(7, 'efficiency', null), env, send as never)).toBe(true)
    const [url, init] = send.mock.calls[0]!
    const parsed = new URL(url)
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${BASE}/traces/${traceIdOf(7)}/annotations`)
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      spanId: spanIdOf(7, 'root'),
      name: 'truth_efficiency',
      annotatorKind: 'HUMAN',
    })
    expect(init.method).toBe('DELETE')
    expect(init.body).toBeUndefined()
    // A delete goes with the delete key, never the main one (#1925).
    expect(init.headers.authorization).toBe('Bearer d')
  })

  it('sends no delete without FACTORY_TRACE_DELETE_TOKEN, and throws naming it (#1925)', async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, status: 204 })
    const mainOnly = { FACTORY_TRACE_BASE_URL: BASE, FACTORY_TRACE_TOKEN: 't' }
    const error = await sendAnnotation(
      annotationOf(7, 'efficiency', null),
      mainOnly,
      send as never,
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TraceDeleteKeyMissing)
    expect(String(error)).toContain('FACTORY_TRACE_DELETE_TOKEN')
    expect(send).not.toHaveBeenCalled()
    // A post still goes with the main key.
    expect(
      await sendAnnotation(annotationOf(7, 'efficiency', 'efficient'), mainOnly, send as never),
    ).toBe(true)
    expect(send.mock.calls[0]![1].headers.authorization).toBe('Bearer t')
  })

  it("a 429 throws LoopTrace's rate limit, with its Retry-After as the runner's wait", async () => {
    for (const label of ['efficient', null]) {
      const send = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '12' }),
      })
      const error = await sendAnnotation(
        annotationOf(7, 'efficiency', label),
        env,
        send as never,
      ).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(AnnotationRateLimited)
      expect(error).toBeInstanceOf(LoopTraceRateLimited)
      expect(error).toMatchObject({ status: 429, retryAfterMs: 12_000, retryAfterSeconds: 12 })
    }
  })

  it('throws on a refusal so the queue retries, a 404 to a post and a 403 to a delete included', async () => {
    const refuse = (status: number) => vi.fn().mockResolvedValue({ ok: false, status }) as never
    await expect(
      sendAnnotation(annotationOf(7, 'efficiency', 'efficient'), env, refuse(500)),
    ).rejects.toThrow('500')
    await expect(
      sendAnnotation(annotationOf(7, 'efficiency', 'efficient'), env, refuse(404)),
    ).rejects.toThrow('404')
    await expect(
      sendAnnotation(annotationOf(7, 'efficiency', null), env, refuse(403)),
    ).rejects.toThrow('403')
  })
})
