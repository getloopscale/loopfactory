import { describe, expect, it } from 'vitest'

import {
  TRUST_ROUTES,
  trustBase,
  trustCanDelete,
  trustCheck,
  trustDeleteKeyCheck,
  TrustDeleteKeyMissing,
  trustEgress,
  trustGuardUrl,
  trustDestination,
  trustHeaders,
  trustUrl,
  withoutTrustKey,
} from './contract'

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

const ID = '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b'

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
    expect(trustUrl(base, TRUST_ROUTES.guard)).toBe(`${base}/guard`)
    expect(TRUST_ROUTES.guard.method).toBe('POST')
    expect(trustUrl(base, TRUST_ROUTES.testValidator)).toBe(`${base}/validators:test`)
    expect(trustUrl(base, TRUST_ROUTES.createValidator)).toBe(`${base}/validators`)
    expect(trustUrl(base, TRUST_ROUTES.deleteValidator, { id: ID })).toBe(
      `${base}/validators/${ID}`,
    )
    expect(() => trustUrl(base, TRUST_ROUTES.deleteValidator)).toThrow(/needs id/)
    expect(trustUrl(base, TRUST_ROUTES.sendConversation)).toBe(`${base}/conversations`)
    expect(trustUrl(base, TRUST_ROUTES.policyViolations)).toBe(`${base}/policy-violations`)
    expect(trustUrl(base, TRUST_ROUTES.themes)).toBe(`${base}/themes`)
    expect(trustUrl(base, TRUST_ROUTES.trends)).toBe(`${base}/trends`)
    for (const [name, route] of Object.entries(TRUST_ROUTES)) {
      expect(route.path.startsWith('/')).toBe(true)
      expect(route.path.startsWith('/v1')).toBe(false)
      // Only the operational version route is documented with no security; every other names its scope (#2039).
      if (name === 'version') expect(route.scope).toBeNull()
      else expect(route.scope).toMatch(/^trust:(read|write|delete)$/)
      // Only a DELETE needs trust:delete, which only the delete key holds (#1958).
      expect(route.scope === 'trust:delete').toBe(route.method === 'DELETE')
    }
  })

  it('tests a validator with trust:read, as the recorded document declares (#2039)', () => {
    expect(TRUST_ROUTES.testValidator).toMatchObject({ method: 'POST', scope: 'trust:read' })
    expect(TRUST_ROUTES.createValidator.scope).toBe('trust:write')
  })

  it('no route needs trust:content, so the factory never reads raw text back (#1959)', () => {
    for (const route of Object.values(TRUST_ROUTES)) {
      expect(route.scope).not.toBe('trust:content')
    }
    expect(TRUST_ROUTES.sendConversation).toMatchObject({ method: 'POST', scope: 'trust:write' })
    for (const route of [TRUST_ROUTES.policyViolations, TRUST_ROUTES.themes, TRUST_ROUTES.trends]) {
      expect(route).toMatchObject({ method: 'GET', scope: 'trust:read' })
    }
  })

  it('trustDestination names the tenant without the key (#1959)', () => {
    const base = 'https://app.getloopscale.com/v1/trust'
    expect(trustDestination({})).toBeUndefined()
    const one = trustDestination(env(base, TOKEN))!
    expect(one).toMatch(/^trust:app\.getloopscale\.com:[0-9a-f]{12}$/)
    expect(one).not.toContain(TOKEN)
    expect(trustDestination(env(base, TOKEN))).toBe(one)
    expect(trustDestination(env(base, 'loopscale_live_other_tenant'))).not.toBe(one)
    expect(trustDestination(env('https://other.example.com/v1/trust', TOKEN))).not.toBe(one)
  })

  it('sends the key only as a bearer token', () => {
    expect(trustHeaders(env(undefined, TOKEN))).toEqual({ authorization: `Bearer ${TOKEN}` })
    expect(trustHeaders({})).toEqual({})
  })

  it('sends a DELETE only with the delete key, and nothing without it (#1958)', () => {
    const both = { FACTORY_TRUST_TOKEN: TOKEN, FACTORY_TRUST_DELETE_TOKEN: 'loopscale_live_del' }
    expect(trustHeaders(both, TRUST_ROUTES.deleteValidator)).toEqual({
      authorization: 'Bearer loopscale_live_del',
    })
    expect(trustHeaders(both, TRUST_ROUTES.createValidator)).toEqual({
      authorization: `Bearer ${TOKEN}`,
    })
    expect(trustCanDelete(both)).toBe(true)
    expect(trustCanDelete(env(undefined, TOKEN))).toBe(false)
    const missing = () => trustHeaders(env(undefined, TOKEN), TRUST_ROUTES.deleteValidator)
    expect(missing).toThrow(TrustDeleteKeyMissing)
    expect(missing).toThrow(/FACTORY_TRUST_DELETE_TOKEN is not set/)
  })

  it('refuses a delete key outside the console prefix, never printing it', () => {
    expect(() => trustDeleteKeyCheck({})).not.toThrow()
    expect(() =>
      trustDeleteKeyCheck({ FACTORY_TRUST_DELETE_TOKEN: 'loopscale_live_d' }),
    ).not.toThrow()
    const attempt = () => trustDeleteKeyCheck({ FACTORY_TRUST_DELETE_TOKEN: 'sk-secret-value' })
    expect(attempt).toThrow(/FACTORY_TRUST_DELETE_TOKEN must be a LoopScale Console key/)
    expect(attempt).not.toThrow(/sk-secret-value/)
  })
})

const GUARD_TOKEN = 'loopscale_live_guard0nly456'
const guarded = (base?: string, token = TOKEN) => ({
  ...env(base, token),
  FACTORY_TRUST_GUARD_TOKEN: GUARD_TOKEN,
})

describe('the guard from the sandbox', () => {
  it('signs the trust host on the firewall with the guard key and keeps it out of the guard URL', () => {
    const e = guarded('https://app.getloopscale.com/v1/trust')
    expect(trustEgress(e)).toEqual([
      { domain: 'app.getloopscale.com', headers: { authorization: `Bearer ${GUARD_TOKEN}` } },
    ])
    expect(JSON.stringify(trustEgress(e))).not.toContain(TOKEN)
    expect(trustGuardUrl(e)).toBe('https://app.getloopscale.com/v1/trust/guard')
    expect(trustGuardUrl(e)).not.toContain('loopscale_live_')
  })

  it("never signs a sandbox's firewall with the factory's own keys", () => {
    const base = 'https://app.getloopscale.com/v1/trust'
    // The firewall signs every path of the host: the main key there would open every trust route to the sandbox.
    expect(() => trustEgress(env(base, TOKEN))).toThrow(
      /trust layer is on, so FACTORY_TRUST_GUARD_TOKEN must be set/,
    )
    expect(() => trustEgress({ ...env(base, TOKEN), FACTORY_TRUST_GUARD_TOKEN: TOKEN })).toThrow(
      /FACTORY_TRUST_GUARD_TOKEN must not be FACTORY_TRUST_TOKEN/,
    )
    const deleteKey = 'loopscale_live_d3l3t3'
    expect(() =>
      trustEgress({
        ...env(base, TOKEN),
        FACTORY_TRUST_DELETE_TOKEN: deleteKey,
        FACTORY_TRUST_GUARD_TOKEN: deleteKey,
      }),
    ).toThrow(/FACTORY_TRUST_GUARD_TOKEN must not be FACTORY_TRUST_DELETE_TOKEN/)
    expect(() => trustEgress({ ...env(base, TOKEN), FACTORY_TRUST_GUARD_TOKEN: 'sk-x' })).toThrow(
      /FACTORY_TRUST_GUARD_TOKEN must be a LoopScale Console key/,
    )
    let message = ''
    try {
      trustEgress({ ...env(base, TOKEN), FACTORY_TRUST_GUARD_TOKEN: TOKEN })
    } catch (error) {
      message = String(error)
    }
    expect(message).not.toContain(TOKEN)
  })

  it('is nothing with the trust layer off', () => {
    expect(trustEgress({})).toEqual([])
    expect(trustGuardUrl({})).toBeUndefined()
  })

  it('refuses a base the firewall cannot sign, naming the trust layer', () => {
    expect(() => trustEgress(guarded('http://127.0.0.1:8080/v1/trust'))).toThrow(
      /trust layer's guard needs an https/,
    )
  })
})

describe('withoutTrustKey', () => {
  it('drops only the rules that carry a trust key: the guard key or the main one', () => {
    const e = guarded('https://app.getloopscale.com/v1/trust')
    const rules = [
      { domain: 'api.anthropic.com', headers: { 'x-api-key': 'k' } },
      ...trustEgress(e),
      { domain: 'registry.npmjs.org' },
      { domain: 'other.example', headers: { authorization: `Bearer ${TOKEN}` } },
    ]
    expect(withoutTrustKey(rules, e)).toEqual([rules[0], rules[2]])
    expect(withoutTrustKey(rules, {})).toEqual(rules)
  })
})
