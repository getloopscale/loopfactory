/**
 * How the factory reaches the LoopScale trust layer (loop-guardrails): only as a customer of the LoopScale Console
 * (#1955), the way it reaches LoopTrace. One base URL that ends in `/v1/trust`, a `loopscale_live_*` key as a bearer
 * token, and every call an entry of `TRUST_ROUTES`. The console's edge drops the service's `/v1`, so
 * `GET <origin>/v1/trust/version` reaches the service's `GET /v1/version`.
 *
 * Nothing else in the factory builds a trust URL: a new call is a new entry here.
 */

import { CONSOLE_KEY_PREFIX, privateHost } from '../trace/contract'

export type TrustEnv = Record<string, string | undefined>

export const TRUST_BASE_VARIABLE = 'FACTORY_TRUST_BASE_URL'
export const TRUST_TOKEN_VARIABLE = 'FACTORY_TRUST_TOKEN'

/** The path every base ends in: the console's prefix for the trust layer. */
export const TRUST_PREFIX = '/v1/trust'

/** A scope a console key holds for the trust layer. */
export type TrustScope = 'trust:read' | 'trust:write'

export type TrustRoute = {
  method: 'GET' | 'POST'
  /** Under the base, with `{name}` for a parameter. */
  path: string
  /** The scope the console key needs for this call. */
  scope: TrustScope
  /** What the factory sends as the JSON body, by field. */
  sends?: readonly string[]
  /** What the factory reads of the answer, by field. */
  reads?: readonly string[]
}

export const TRUST_ROUTES = {
  /** Which build of the service answered, read by the repository doctor. */
  version: {
    method: 'GET',
    path: '/version',
    scope: 'trust:read',
    reads: ['name', 'version', 'gitSha', 'builtAt'],
  },
  /** The validators the service runs, and the version of their catalog. */
  validators: {
    method: 'GET',
    path: '/validators',
    scope: 'trust:read',
    reads: ['catalogVersion', 'validators'],
  },
  /** One block or rewrite the factory made on its own (#1960), posted by the `report-enforcement` job. */
  enforcementEvents: {
    method: 'POST',
    path: '/enforcement-events',
    scope: 'trust:write',
    sends: ['idempotencyKey', 'kind', 'policy', 'source', 'taskId', 'sessionId', 'occurredAt'],
  },
  /** The enforcement log since a time, read by the repository doctor to count events per policy (#1960). */
  enforcementEventLog: {
    method: 'GET',
    path: '/enforcement-events',
    scope: 'trust:read',
    reads: ['events'],
  },
} as const satisfies Record<string, TrustRoute>

function parse(value: string): URL {
  try {
    return new URL(value)
  } catch {
    throw new Error(`${TRUST_BASE_VARIABLE} is not a URL`)
  }
}

function fromBase(value: string): string {
  const url = parse(value)
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && privateHost(url.hostname)))) {
    throw new Error(
      `${TRUST_BASE_VARIABLE} must be https, or http only to a loopback or private address: ${url.protocol}//${url.host}`,
    )
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (!path.endsWith(TRUST_PREFIX) || url.search || url.hash) {
    throw new Error(
      `${TRUST_BASE_VARIABLE} must end in ${TRUST_PREFIX}, the LoopScale Console prefix for the trust layer: ${url.protocol}//${url.host}${url.pathname}`,
    )
  }
  return `${url.origin}${path}`
}

const valueOf = (env: TrustEnv, name: string) => env[name]?.trim() || undefined

/**
 * Refuses, naming the variable and never the token, a trust configuration outside the console contract: a base that
 * does not end in `/v1/trust`, a token that is not a console key, or one of the two without the other. Called at
 * startup; with neither set the trust layer is off.
 */
export function trustCheck(env: TrustEnv = process.env): void {
  const base = valueOf(env, TRUST_BASE_VARIABLE)
  const token = valueOf(env, TRUST_TOKEN_VARIABLE)
  if (!base && !token) return
  if (!base) throw new Error(`${TRUST_BASE_VARIABLE} is not set, but ${TRUST_TOKEN_VARIABLE} is`)
  fromBase(base)
  if (!token) throw new Error(`${TRUST_TOKEN_VARIABLE} is not set, but ${TRUST_BASE_VARIABLE} is`)
  if (!token.startsWith(CONSOLE_KEY_PREFIX)) {
    throw new Error(
      `${TRUST_TOKEN_VARIABLE} must be a LoopScale Console key, starting with ${CONSOLE_KEY_PREFIX}`,
    )
  }
}

/**
 * The base every trust route is under, with no trailing slash, or undefined when the trust layer is off (neither
 * variable set). Throws, naming the variable, for a configuration outside the console contract.
 */
export function trustBase(env: TrustEnv = process.env): string | undefined {
  trustCheck(env)
  const base = valueOf(env, TRUST_BASE_VARIABLE)
  return base ? fromBase(base) : undefined
}

/** The URL of a route under the base, with `query` as its query string. A parameter of the path that was not given throws. */
export function trustUrl(
  base: string,
  route: TrustRoute,
  params: Record<string, string> = {},
  query: Record<string, string> = {},
): string {
  const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name]
    if (value === undefined) throw new Error(`the route ${route.path} needs ${name}`)
    return encodeURIComponent(value)
  })
  const search = new URLSearchParams(query).toString()
  return `${base}${path}${search ? `?${search}` : ''}`
}

/** The console key as a bearer token: the only place the key goes. */
export function trustHeaders(env: TrustEnv): Record<string, string> {
  const token = valueOf(env, TRUST_TOKEN_VARIABLE)
  return token ? { authorization: `Bearer ${token}` } : {}
}
