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
  /**
   * The inline guard (#1957): an agent's tool input before it runs and its output before the agent reads it. Called
   * from the sandbox by the factory's hook, never with the key: the firewall attaches it (`trustEgress`).
   */
  guard: {
    method: 'POST',
    path: '/guard',
    scope: 'trust:read',
    sends: ['direction', 'content', 'tool'],
    reads: ['action', 'reason', 'content'],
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

/** The URL of a route under the base. A parameter of the path that was not given throws. */
export function trustUrl(
  base: string,
  route: TrustRoute,
  params: Record<string, string> = {},
): string {
  const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name]
    if (value === undefined) throw new Error(`the route ${route.path} needs ${name}`)
    return encodeURIComponent(value)
  })
  return `${base}${path}`
}

/** The console key as a bearer token: the only place the key goes. */
export function trustHeaders(env: TrustEnv): Record<string, string> {
  const token = valueOf(env, TRUST_TOKEN_VARIABLE)
  return token ? { authorization: `Bearer ${token}` } : {}
}

/**
 * The firewall rule that signs the sandbox's calls to the trust layer (#1957): the host of the base with the console
 * key as a bearer token, attached outside the sandbox. None when the trust layer is off. Only an https base can be
 * signed (the firewall attaches nothing over plain HTTP) and reached as a domain, so another one throws, naming the
 * trust layer.
 */
export function trustEgress(
  env: TrustEnv = process.env,
): { domain: string; headers: Record<string, string> }[] {
  const base = trustBase(env)
  if (!base) return []
  const url = new URL(base)
  if (url.protocol !== 'https:') {
    throw new Error(
      `the trust layer's guard needs an https ${TRUST_BASE_VARIABLE}: the sandbox's firewall signs only https`,
    )
  }
  return [{ domain: url.hostname, headers: trustHeaders(env) }]
}

/** The URL of the inline guard, with no key in it, or undefined when the trust layer is off. */
export function trustGuardUrl(env: TrustEnv = process.env): string | undefined {
  const base = trustBase(env)
  return base ? trustUrl(base, TRUST_ROUTES.guard) : undefined
}

/**
 * The rules without the one that signs the trust layer: for a sandbox where no guard hook runs (an interactive
 * terminal), so the console key is on no firewall that has no use for it. Every other rule is kept as it is.
 */
export function withoutTrustKey<R extends { domain: string; headers?: Record<string, string> }>(
  rules: R[],
  env: TrustEnv = process.env,
): R[] {
  const token = valueOf(env, TRUST_TOKEN_VARIABLE)
  if (!token) return rules
  return rules.filter(
    (rule) => !Object.values(rule.headers ?? {}).some((value) => value.includes(token)),
  )
}
