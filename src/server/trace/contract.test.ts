import { describe, expect, it } from 'vitest'

import {
  privateHost,
  traceBase,
  traceDestination,
  traceHeaders,
  traceUrl,
  TRACE_ROUTES,
} from './contract'

const BASE = 'https://app.staging.getloopscale.com/v1/lens'

describe('traceBase', () => {
  it.each([undefined, '', '   '])('is off for %j', (value) => {
    expect(traceBase({ FACTORY_TRACE_BASE_URL: value })).toBeUndefined()
    expect(traceBase({ FACTORY_TRACE_ENDPOINT: value })).toBeUndefined()
  })

  it.each([
    BASE,
    `${BASE}/`,
    'http://127.0.0.1:4320/v1/lens',
    'http://localhost:4320/v1/lens',
    'http://10.1.2.3/v1/lens',
    'http://172.16.0.1/v1/lens',
    'http://192.168.1.10/v1/lens',
    'http://[::1]:4320/v1/lens',
    'http://[fd12::1]/v1/lens',
  ])('accepts the console base %s', (value) => {
    expect(traceBase({ FACTORY_TRACE_BASE_URL: ` ${value} ` })).toBe(value.replace(/\/$/, ''))
  })

  it.each([
    'http://127.0.0.1:4318/v1',
    'http://127.0.0.1:4318/v1/traces',
    'http://127.0.0.1:4318',
    `${BASE}/traces`,
    'https://app.staging.getloopscale.com/v1/lens2',
    'https://app.staging.getloopscale.com/lens',
    `${BASE}?a=1`,
  ])('refuses %s, which is not under the console prefix', (value) => {
    expect(() => traceBase({ FACTORY_TRACE_BASE_URL: value })).toThrow(
      /^FACTORY_TRACE_BASE_URL must end in \/v1\/lens/,
    )
  })

  it.each([
    'http://example.com/v1/lens',
    'http://8.8.8.8/v1/lens',
    'http://172.32.0.1/v1/lens',
    'http://[2001:db8::1]/v1/lens',
    'ftp://127.0.0.1/v1/lens',
  ])('refuses %s, which is clear text to a public host or not http', (value) => {
    expect(() => traceBase({ FACTORY_TRACE_BASE_URL: value })).toThrow(
      /^FACTORY_TRACE_BASE_URL must be https, or http only to a loopback or private address: /,
    )
  })

  it('names the scheme and host it refused, never the credentials', () => {
    expect(() =>
      traceBase({ FACTORY_TRACE_BASE_URL: 'http://user:secret@example.com:80/v1/lens' }),
    ).toThrow(/: http:\/\/example\.com$/)
  })

  it.each(['app.example/v1/lens', 'https://', 'not a url'])('refuses %j as not a URL', (value) => {
    expect(() => traceBase({ FACTORY_TRACE_BASE_URL: value })).toThrow(
      'FACTORY_TRACE_BASE_URL is not a URL',
    )
  })

  it('reads FACTORY_TRACE_ENDPOINT as the ingest URL under the base when the base is not set', () => {
    expect(traceBase({ FACTORY_TRACE_ENDPOINT: `${BASE}/traces` })).toBe(BASE)
  })

  it('refuses a FACTORY_TRACE_ENDPOINT outside the console contract, naming that variable', () => {
    expect(() => traceBase({ FACTORY_TRACE_ENDPOINT: 'http://localhost:4318/v1/traces' })).toThrow(
      /^FACTORY_TRACE_ENDPOINT must be <origin>\/v1\/lens\/traces/,
    )
  })

  it('takes FACTORY_TRACE_BASE_URL over FACTORY_TRACE_ENDPOINT', () => {
    expect(
      traceBase({
        FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:4320/v1/lens',
        FACTORY_TRACE_ENDPOINT: `${BASE}/traces`,
      }),
    ).toBe('http://127.0.0.1:4320/v1/lens')
  })
})

describe('traceDestination (#1748)', () => {
  it('is the host of the base, with its port, and undefined with tracing off', () => {
    expect(traceDestination({})).toBeUndefined()
    expect(
      traceDestination({ FACTORY_TRACE_BASE_URL: 'https://console.example.com/v1/lens' }),
    ).toBe('console.example.com')
    expect(traceDestination({ FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:8080/v1/lens/' })).toBe(
      '127.0.0.1:8080',
    )
  })
})

describe('traceUrl', () => {
  it('puts every route under the base and encodes its parameters', () => {
    expect(traceUrl(BASE, TRACE_ROUTES.ingest)).toBe(`${BASE}/traces`)
    expect(traceUrl(BASE, TRACE_ROUTES.list)).toBe(`${BASE}/traces`)
    expect(traceUrl(BASE, TRACE_ROUTES.detail, { traceId: 'a/b' })).toBe(`${BASE}/traces/a%2Fb`)
  })

  it('refuses a route parameter it was not given', () => {
    expect(() => traceUrl(BASE, TRACE_ROUTES.detail)).toThrow('traceId')
  })
})

describe('traceHeaders', () => {
  it('sends the key as a bearer token, and nothing without one', () => {
    expect(traceHeaders({ FACTORY_TRACE_TOKEN: ' loopscale_live_x ' })).toEqual({
      authorization: 'Bearer loopscale_live_x',
    })
    expect(traceHeaders({})).toEqual({})
  })
})

describe('privateHost', () => {
  it('reads brackets off an IPv6 host', () => {
    expect(privateHost('[::1]')).toBe(true)
    expect(privateHost('::1')).toBe(true)
    expect(privateHost('[::2]')).toBe(false)
  })
})
