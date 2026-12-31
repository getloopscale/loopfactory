import { describe, expect, it } from 'vitest'

import { TRUST_ROUTES, trustBase, trustCheck, trustHeaders, trustUrl } from './contract'

const TOKEN = 'loopscale_live_abc123'
const env = (base?: string, token?: string) => ({
  FACTORY_TRUST_BASE_URL: base,
  FACTORY_TRUST_TOKEN: token,
})

describe('trustBase', () => {
  it('is off with neither variable', () => {
    expect(trustBase({})).toBeUndefined()
    expect(trustBase(env(' ', ' '))).toBeUndefined()
    expect(() => trustCheck({})).not.toThrow()
  })

  it('takes a base that ends in /v1/trust, with or without a trailing slash', () => {
    expect(trustBase(env('https://app.getloopscale.com/v1/trust', TOKEN))).toBe(
      'https://app.getloopscale.com/v1/trust',
    )
    expect(trustBase(env('http://127.0.0.1:8080/v1/trust/', TOKEN))).toBe(
      'http://127.0.0.1:8080/v1/trust',
    )
  })

  it('refuses a base that does not end in /v1/trust', () => {
    for (const base of [
      'https://app.getloopscale.com/v1/lens',
      'https://app.getloopscale.com/v1',
      'https://app.getloopscale.com/v1/trust/version',
      'https://app.getloopscale.com/v1/trust?x=1',
      'not a url',
    ]) {
      expect(() => trustBase(env(base, TOKEN))).toThrow(/FACTORY_TRUST_BASE_URL/)
    }
  })

  it('refuses clear-text http to a public host', () => {
    expect(() => trustBase(env('http://app.getloopscale.com/v1/trust', TOKEN))).toThrow(
      /FACTORY_TRUST_BASE_URL must be https/,
    )
  })

  it('refuses a token outside the console prefix, never printing it', () => {
    const attempt = () =>
      trustCheck(env('https://app.getloopscale.com/v1/trust', 'sk-secret-value'))
    expect(attempt).toThrow(/FACTORY_TRUST_TOKEN must be a LoopScale Console key/)
    expect(attempt).not.toThrow(/sk-secret-value/)
  })

  it('refuses one variable without the other, naming the missing one', () => {
    expect(() => trustCheck(env('https://app.getloopscale.com/v1/trust'))).toThrow(
      /FACTORY_TRUST_TOKEN is not set/,
    )
    expect(() => trustCheck(env(undefined, TOKEN))).toThrow(/FACTORY_TRUST_BASE_URL is not set/)
  })
})

describe('TRUST_ROUTES', () => {
  it('builds every URL under the base from TRUST_ROUTES', () => {
    const base = 'https://app.getloopscale.com/v1/trust'
    expect(trustUrl(base, TRUST_ROUTES.version)).toBe(`${base}/version`)
    expect(trustUrl(base, TRUST_ROUTES.validators)).toBe(`${base}/validators`)
    expect(trustUrl(base, TRUST_ROUTES.enforcementEvents)).toBe(`${base}/enforcement-events`)
    expect(
      trustUrl(base, TRUST_ROUTES.enforcementEventLog, {}, { since: '2026-12-30T00:00:00.000Z' }),
    ).toBe(`${base}/enforcement-events?since=2026-12-30T00%3A00%3A00.000Z`)
    expect(TRUST_ROUTES.enforcementEvents.scope).toBe('trust:write')
    for (const route of Object.values(TRUST_ROUTES)) {
      expect(route.path.startsWith('/')).toBe(true)
      expect(route.path.startsWith('/v1')).toBe(false)
      expect(route.scope).toMatch(/^trust:(read|write)$/)
    }
  })

  it('sends the key only as a bearer token', () => {
    expect(trustHeaders(env(undefined, TOKEN))).toEqual({ authorization: `Bearer ${TOKEN}` })
    expect(trustHeaders({})).toEqual({})
  })
})
