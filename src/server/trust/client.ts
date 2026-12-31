/**
 * The one client of the LoopScale trust layer (#1955). Every call is an entry of `TRUST_ROUTES`, the key goes only as
 * `Authorization: Bearer`, and no error it throws carries the key: messages pass through `redactSecrets`, and the
 * answer's headers and the request are never kept. A refusal for the console's rate limit (429, or 503 with
 * `Retry-After`) is `TrustRateLimited`, a wait, like `TraceRateLimited`.
 */

import { z } from 'zod'

import { redactSecrets } from '../factory/transcript'
import { limitOf } from '../trace/rate-limit'

import {
  TRUST_ROUTES,
  TRUST_TOKEN_VARIABLE,
  trustBase,
  trustHeaders,
  trustUrl,
  type TrustEnv,
  type TrustRoute,
} from './contract'

/** How long one call may take before it is given up. */
export const TRUST_TIMEOUT_MS = 4000

/** Removes the key the factory holds, and any console key, from a text that may leave the process. */
function clean(text: string, env: TrustEnv): string {
  const token = env[TRUST_TOKEN_VARIABLE]?.trim()
  const without = token ? text.split(token).join('[redacted]') : text
  return redactSecrets(without)
}

/**
 * The trust layer gave no answer the factory reads: down, refused, or answered in another shape. `status` is the
 * HTTP status of a refusal, undefined when no answer came.
 */
export class TrustUnreached extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'TrustUnreached'
  }
}

/** The console refused for its rate limit: call again once `retryAfterMs` has passed. A wait, not a failure. */
export class TrustRateLimited extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(`the trust layer answered ${status}: wait ${retryAfterMs} ms`)
    this.name = 'TrustRateLimited'
  }
}

/** Thrown when a call is asked for with the trust layer off. */
export class TrustOff extends Error {
  constructor() {
    super('the trust layer is off: FACTORY_TRUST_BASE_URL is not set')
    this.name = 'TrustOff'
  }
}

export type TrustCallOptions = {
  env?: TrustEnv
  send?: typeof fetch
  params?: Record<string, string>
  body?: unknown
  now?: Date
  /** Refusals whose JSON answer the caller reads, besides a 2xx (the guard's 422). */
  accept?: readonly number[]
}

/** Sends one route and answers its JSON. Throws `TrustOff`, `TrustRateLimited` or `TrustUnreached`. */
export async function trustCall(
  route: TrustRoute,
  options: TrustCallOptions = {},
): Promise<unknown> {
  return (await trustAnswer(route, options)).body
}

/**
 * Sends one route and answers its status and JSON: a 2xx, or a status the caller listed in `accept`. Throws
 * `TrustOff`, `TrustRateLimited` or `TrustUnreached` (with the status of a refusal) otherwise.
 */
export async function trustAnswer(
  route: TrustRoute,
  options: TrustCallOptions = {},
): Promise<{ status: number; body: unknown }> {
  const env = options.env ?? process.env
  const send = options.send ?? fetch
  const base = trustBase(env)
  if (!base) throw new TrustOff()
  const url = trustUrl(base, route, options.params)
  const where = `${route.method} ${url}`
  let response: Response
  try {
    response = await send(url, {
      method: route.method,
      headers: {
        ...trustHeaders(env),
        accept: 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(TRUST_TIMEOUT_MS),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new TrustUnreached(clean(`${where} was not answered: ${reason}`, env))
  }
  const wait = limitOf(response.status, response.headers.get('retry-after'), options.now)
  if (wait !== undefined) throw new TrustRateLimited(response.status, wait)
  if (!response.ok && !options.accept?.includes(response.status)) {
    const text = (await response.text().catch(() => '')).slice(0, 300)
    throw new TrustUnreached(
      clean(`${where} answered ${response.status}${text ? `: ${text}` : ''}`, env),
      response.status,
    )
  }
  try {
    return { status: response.status, body: await response.json() }
  } catch {
    throw new TrustUnreached(
      clean(`${where} answered something that is not JSON`, env),
      response.status,
    )
  }
}

/** What `GET version` answers, in the field names the service has used. */
const versionAnswer = z.object({
  name: z.string().optional(),
  version: z.string().optional(),
  gitSha: z.string().optional(),
  git_sha: z.string().optional(),
  builtAt: z.string().optional(),
  built_at: z.string().optional(),
})

export type TrustVersion = { name: string; build: string; gitSha: string; builtAt: string }

/** Which build of the trust layer answered: its version, else its git sha. */
export async function readTrustVersion(options: TrustCallOptions = {}): Promise<TrustVersion> {
  const route = TRUST_ROUTES.version
  const parsed = versionAnswer.safeParse(await trustCall(route, options))
  const gitSha = parsed.success ? (parsed.data.gitSha ?? parsed.data.git_sha ?? '') : ''
  const build = parsed.success ? parsed.data.version || gitSha : ''
  if (!parsed.success || !build) {
    throw new TrustUnreached(`${route.method} ${route.path} answered no version or git sha`)
  }
  return {
    name: parsed.data.name ?? '',
    build,
    gitSha,
    builtAt: parsed.data.builtAt ?? parsed.data.built_at ?? '',
  }
}

/** A validator as its name, or an object that names it by `id` or `name`. */
const validator = z.union([
  z.string(),
  z.object({ id: z.string() }).transform((v) => v.id),
  z.object({ name: z.string() }).transform((v) => v.name),
])
const validatorsAnswer = z.object({
  catalogVersion: z.number(),
  validators: z.array(validator),
})

export type TrustValidators = { catalogVersion: number; validators: string[] }

/** The validators the trust layer runs, by name, and the version of their catalog. */
export async function readTrustValidators(
  options: TrustCallOptions = {},
): Promise<TrustValidators> {
  const route = TRUST_ROUTES.validators
  const parsed = validatorsAnswer.safeParse(await trustCall(route, options))
  if (!parsed.success) {
    throw new TrustUnreached(`${route.method} ${route.path} answered in another shape`)
  }
  return {
    catalogVersion: parsed.data.catalogVersion,
    validators: parsed.data.validators,
  }
}
