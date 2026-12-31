/**
 * How the factory reaches the LoopScale trust layer (loop-guardrails): only as a customer of the LoopScale Console
 * (#1955), the way it reaches LoopTrace. One base URL that ends in `/v1/trust`, a `loopscale_live_*` key as a bearer
 * token, and every call an entry of `TRUST_ROUTES`. The console's edge drops the service's `/v1`, so
 * `GET <origin>/v1/trust/version` reaches the service's `GET /v1/version`.
 *
 * Nothing else in the factory builds a trust URL: a new call is a new entry here.
 */

import { createHash } from 'node:crypto'

import { CONSOLE_KEY_PREFIX, privateHost } from '../trace/contract'

export type TrustEnv = Record<string, string | undefined>

export const TRUST_BASE_VARIABLE = 'FACTORY_TRUST_BASE_URL'
export const TRUST_TOKEN_VARIABLE = 'FACTORY_TRUST_TOKEN'
/**
 * The console key that holds only `trust:delete` (#1958), as LoopTrace's delete key (#1925). The main key is never
 * widened: every `DELETE` route goes with this one, every other route with the main one (`trustHeaders`).
 */
export const TRUST_DELETE_TOKEN_VARIABLE = 'FACTORY_TRUST_DELETE_TOKEN'
/**
 * The console key a sandbox's firewall signs the trust host with, for the tool guard (#1957): a key of its own that
 * holds only `trust:write` (the guard is a POST and the console has no narrower trust scope). The firewall signs every path of the host, so the factory's own keys are never used
 * there: a command in the sandbox could call any trust route with them.
 */
export const TRUST_GUARD_TOKEN_VARIABLE = 'FACTORY_TRUST_GUARD_TOKEN'

/** The path every base ends in: the console's prefix for the trust layer. */
export const TRUST_PREFIX = '/v1/trust'

/** A scope a console key holds for the trust layer. */
export type TrustScope = 'trust:read' | 'trust:write' | 'trust:delete'

export type TrustRoute = {
  method: 'GET' | 'POST' | 'DELETE'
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
   * The inline guard: every text the factory publishes passes it (#1956), and so does an agent's tool input and
   * output (#1957). It answers `allow`, `modify` with the rewritten text, or 422 `POLICY_BLOCKED` naming the policy. The
   * tool guard calls it from the sandbox with no key: the firewall attaches it (`trustEgress`).
   */
  guard: {
    method: 'POST',
    path: '/guard',
    scope: 'trust:write',
    sends: ['direction', 'content', 'tool'],
    reads: ['action', 'content', 'code', 'policy', 'reason'],
  },
  /** Runs a validator's spec on a sample before it is created (#1958). */
  testValidator: {
    method: 'POST',
    path: '/validators:test',
    scope: 'trust:write',
    sends: ['validator', 'sample'],
    reads: ['matched', 'matches'],
  },
  /** Creates one of the factory's own validators (#1958). */
  createValidator: {
    method: 'POST',
    path: '/validators',
    scope: 'trust:write',
    sends: ['name', 'kind', 'pattern', 'action'],
  },
  /** Deletes a validator the factory created and no longer declares (#1958); goes with the delete key. */
  deleteValidator: {
    method: 'DELETE',
    path: '/validators/{name}',
    scope: 'trust:delete',
  },
  /**
   * Hands one finished conversation, redacted, to the observation plane (#1959): the owner's chat with an assistant,
   * an exchange with a stopped task's agent, or an agent pass's transcript. Sent only by the `send-conversation` job.
   */
  sendConversation: {
    method: 'POST',
    path: '/conversations',
    scope: 'trust:write',
    sends: ['id', 'channel', 'startedAt', 'endedAt', 'metadata', 'messages'],
  },
  /** The policy violations the trust layer recorded in the workspace's conversations (#1959), never their text. */
  policyViolations: {
    method: 'GET',
    path: '/policy-violations',
    scope: 'trust:read',
    reads: ['violations'],
  },
  /** The themes the trust layer found in the workspace's conversations (#1959). */
  themes: {
    method: 'GET',
    path: '/themes',
    scope: 'trust:read',
    reads: ['themes'],
  },
  /** Sentiment and intent over time in the workspace's conversations (#1959). */
  trends: {
    method: 'GET',
    path: '/trends',
    scope: 'trust:read',
    reads: ['trends'],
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

/**
 * The tenant a conversation is sent to (#1959): the console's host and a short fingerprint of the key, which names
 * the workspace, so a move to another tenant on the same console sends again. Undefined when the trust layer is off.
 * It is recorded in `trace_sent` under the `trust:` prefix, apart from any LoopTrace destination; the key itself is
 * never in it.
 */
export function trustDestination(env: TrustEnv = process.env): string | undefined {
  const base = trustBase(env)
  const token = valueOf(env, TRUST_TOKEN_VARIABLE)
  if (!base || !token) return undefined
  const fingerprint = createHash('sha256').update(token).digest('hex').slice(0, 12)
  return `trust:${new URL(base).host}:${fingerprint}`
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

/** A `DELETE` was asked for with no delete key set: it is not sent. The message names the variable to set. */
export class TrustDeleteKeyMissing extends Error {
  readonly variable = TRUST_DELETE_TOKEN_VARIABLE

  constructor(route: Pick<TrustRoute, 'method'> & { path?: string }) {
    super(
      `${TRUST_DELETE_TOKEN_VARIABLE} is not set, so ${route.method}${route.path ? ` ${route.path}` : ''} was not sent: the main key holds no trust:delete`,
    )
    this.name = 'TrustDeleteKeyMissing'
  }
}

/**
 * The console key a route goes with, as a bearer token: the only place a key goes. The delete key for a `DELETE`
 * route, the main key for any other, or no header when the main key is not set. A `DELETE` with no delete key throws
 * `TrustDeleteKeyMissing`, so it is never sent with the main key.
 */
export function trustHeaders(
  env: TrustEnv,
  route: Pick<TrustRoute, 'method'> & { path?: string } = { method: 'GET' },
): Record<string, string> {
  if (route.method === 'DELETE') {
    const token = valueOf(env, TRUST_DELETE_TOKEN_VARIABLE)
    if (!token) throw new TrustDeleteKeyMissing(route)
    return { authorization: `Bearer ${token}` }
  }
  const token = valueOf(env, TRUST_TOKEN_VARIABLE)
  return token ? { authorization: `Bearer ${token}` } : {}
}

/**
 * The firewall rule that signs the sandbox's calls to the trust layer (#1957): the host of the base with the guard
 * key (`FACTORY_TRUST_GUARD_TOKEN`, never the factory's own) as a bearer token, attached outside the sandbox. None
 * when the trust layer is off. Only an https base can be signed (the firewall attaches nothing over plain HTTP) and reached as a domain, so another one throws, naming the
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
  return [{ domain: url.hostname, headers: { authorization: `Bearer ${trustGuardKey(env)}` } }]
}

/**
 * The guard key, refused, naming the variables and never a value, when it is unset, not a console key, or one of the
 * factory's own keys: the sandbox is then not started rather than signed with a key that opens every trust route.
 */
function trustGuardKey(env: TrustEnv): string {
  const key = valueOf(env, TRUST_GUARD_TOKEN_VARIABLE)
  if (!key) {
    throw new Error(
      `the trust layer is on, so ${TRUST_GUARD_TOKEN_VARIABLE} must be set: a sandbox's firewall is never signed with ${TRUST_TOKEN_VARIABLE}`,
    )
  }
  for (const own of [TRUST_TOKEN_VARIABLE, TRUST_DELETE_TOKEN_VARIABLE]) {
    if (key === valueOf(env, own))
      throw new Error(`${TRUST_GUARD_TOKEN_VARIABLE} must not be ${own}`)
  }
  if (!key.startsWith(CONSOLE_KEY_PREFIX)) {
    throw new Error(
      `${TRUST_GUARD_TOKEN_VARIABLE} must be a LoopScale Console key, starting with ${CONSOLE_KEY_PREFIX}`,
    )
  }
  return key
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
  const tokens = [TRUST_TOKEN_VARIABLE, TRUST_GUARD_TOKEN_VARIABLE]
    .map((name) => valueOf(env, name))
    .filter((token): token is string => token !== undefined)
  if (tokens.length === 0) return rules
  return rules.filter(
    (rule) =>
      !Object.values(rule.headers ?? {}).some((value) => tokens.some((t) => value.includes(t))),
  )
}

/** Whether a `DELETE` can be sent: the delete key is set. */
export const trustCanDelete = (env: TrustEnv = process.env): boolean =>
  valueOf(env, TRUST_DELETE_TOKEN_VARIABLE) !== undefined

/**
 * Refuses, naming the variable and never the value, a trust delete key that is not a console key. Called at startup
 * beside `trustCheck`; an unset delete key is accepted, and the validator sync then never deletes.
 */
export function trustDeleteKeyCheck(env: TrustEnv = process.env): void {
  const token = valueOf(env, TRUST_DELETE_TOKEN_VARIABLE)
  if (token && !token.startsWith(CONSOLE_KEY_PREFIX)) {
    throw new Error(
      `${TRUST_DELETE_TOKEN_VARIABLE} must be a LoopScale Console key, starting with ${CONSOLE_KEY_PREFIX}`,
    )
  }
}
