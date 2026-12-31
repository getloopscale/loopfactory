import { gunzipSync } from 'node:zlib'

import { describe, expect, it } from 'vitest'

import { acceptsGzip, jsonAnswer } from './json-answer'

const LARGE = { tasks: Array.from({ length: 200 }, (_, id) => ({ id, title: `task ${id}` })) }
const asking = (encoding?: string) =>
  new Request('http://panel/api/panel/tasks', {
    headers: encoding === undefined ? {} : { 'accept-encoding': encoding },
  })

describe('jsonAnswer', () => {
  it('gzips a JSON answer the client accepts gzip for', async () => {
    const answer = jsonAnswer(asking('gzip, deflate, br'), LARGE)

    expect(answer.headers.get('content-encoding')).toBe('gzip')
    expect(answer.headers.get('vary')).toBe('accept-encoding')
    expect(answer.headers.get('content-type')).toContain('application/json')
    const bytes = Buffer.from(await answer.arrayBuffer())
    expect(bytes.length).toBeLessThan(JSON.stringify(LARGE).length)
    expect(JSON.parse(gunzipSync(bytes).toString())).toEqual(LARGE)
  })

  it('answers plain JSON to a client that does not accept gzip', async () => {
    const answer = jsonAnswer(asking(), LARGE)

    expect(answer.headers.get('content-encoding')).toBeNull()
    expect(await answer.json()).toEqual(LARGE)
  })

  it('leaves a small answer as it is', async () => {
    const answer = jsonAnswer(asking('gzip'), { ok: true })

    expect(answer.headers.get('content-encoding')).toBeNull()
    expect(await answer.json()).toEqual({ ok: true })
  })
})

describe('acceptsGzip', () => {
  it('reads the weights of accept-encoding', () => {
    expect(acceptsGzip('gzip')).toBe(true)
    expect(acceptsGzip('br;q=1.0, gzip;q=0.8')).toBe(true)
    expect(acceptsGzip('*')).toBe(true)
    expect(acceptsGzip('gzip;q=0')).toBe(false)
    expect(acceptsGzip('identity')).toBe(false)
    expect(acceptsGzip(null)).toBe(false)
  })
})
