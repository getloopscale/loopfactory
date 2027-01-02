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
  TRUST_DELETE_TOKEN_VARIABLE,
  TRUST_ROUTES,
  TRUST_GUARD_TOKEN_VARIABLE,
  TRUST_TOKEN_VARIABLE,
  trustBase,
  trustHeaders,
  trustUrl,
  type TrustEnv,
  type TrustRoute,
} from './contract'

/** How long one call may take before it is given up. */
export const TRUST_TIMEOUT_MS = 4000

/** Removes the keys the factory holds, and any console key, from a text that may leave the process. */
function clean(text: string, env: TrustEnv): string {
  let without = text
  for (const variable of [
    TRUST_TOKEN_VARIABLE,
    TRUST_DELETE_TOKEN_VARIABLE,
    TRUST_GUARD_TOKEN_VARIABLE,
  ]) {
    const token = env[variable]?.trim()
    if (token) without = without.split(token).join('[redacted]')
  }
  return redactSecrets(without)
}

const refusal = z.object({
  code: z.string().optional(),
  error: z.union([z.string(), z.object({ code: z.string().optional() }).passthrough()]).optional(),
})

/** The service's code in a refusal (`{ code }` or `{ error: { code } }`, or `{ error: 'CODE' }`), if it names one. */
function codeOf(text: string): string | undefined {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return undefined
  }
  const parsed = refusal.safeParse(body)
  if (!parsed.success) return undefined
  const { code, error } = parsed.data
  if (code) return code
  if (typeof error === 'string') return /^[A-Z][A-Z0-9_]*$/.test(error) ? error : undefined
  return error?.code
}

/**
 * The trust layer gave no answer the factory reads: down, refused, or answered in another shape. `status` is the
 * HTTP status of a refusal, undefined when no answer came; `code` the service's code in a refusal (`INVALID_SPEC`).
 */
export class TrustUnreached extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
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
  query?: Record<string, string>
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
  const url = trustUrl(base, route, options.params, options.query)
  const where = `${route.method} ${url}`
  // A DELETE with no delete key throws here, before anything is sent.
  const authorization = trustHeaders(env, route)
  let response: Response
  try {
    response = await send(url, {
      method: route.method,
      headers: {
        ...authorization,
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
    const whole = await response.text().catch(() => '')
    const text = whole.slice(0, 300)
    throw new TrustUnreached(
      clean(`${where} answered ${response.status}${text ? `: ${text}` : ''}`, env),
      response.status,
      codeOf(whole),
    )
  }
  if (response.status === 204) return { status: response.status, body: undefined }
  const body = await response.text().catch(() => '')
  if (!body.trim()) return { status: response.status, body: undefined }
  try {
    return { status: response.status, body: JSON.parse(body) as unknown }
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

/**
 * A validator as its name, or an object that names it by `name` or, failing that, `id`. A tenant validator carries
 * both, a UUID `id` and its `name` (#2018); a platform one only its `id`, which is its name.
 */
const validator = z.union([
  z.string().transform((name) => ({ name, id: name })),
  z
    .object({ id: z.string().optional(), name: z.string().optional() })
    .refine((v) => v.id !== undefined || v.name !== undefined)
    .transform((v) => ({ name: v.name ?? v.id ?? '', id: v.id ?? v.name ?? '' })),
])
const validatorsAnswer = z.object({
  catalogVersion: z.number(),
  validators: z.array(validator),
})

/** A validator the trust layer runs: its name, and the `id` a delete takes. */
export type TrustValidatorEntry = { name: string; id: string }

export type TrustValidators = { catalogVersion: number; validators: TrustValidatorEntry[] }

/** The validators the trust layer runs, by name with their ids, and the version of their catalog. */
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

/**
 * The spec the service runs (`regex-match`, on RE2: no lookaround, no backreference; `flags` without `g` or `y`).
 * `modify` replaces a match with `replacement` (the service's default is `[BLOCKED]`); `block` refuses the content.
 */
export type TrustRegexSpec = {
  kind: 'regex-match'
  pattern: string
  flags?: string
  action: 'block' | 'modify'
  replacement?: string
}

/** A validator as `POST validators` creates it (#1958, #2018): `{name, spec}`, nothing else (the service is strict). */
export type TrustValidatorSpec = { name: string; spec: TrustRegexSpec }

/** What `POST validators:test` answers: `{valid: true, result: {action, ...}}`, or `{valid: true}` with no content. */
const testAnswer = z.object({
  valid: z.boolean(),
  result: z.object({ action: z.string() }).passthrough().optional(),
})

/**
 * Whether the service's run of a spec on a sample, as output, matches it: its `result.action` is the spec's own
 * action (`modify`, or `block` for a blocking spec). A refusal (`INVALID_SPEC`) throws `TrustUnreached`.
 */
export async function testTrustValidator(
  spec: TrustRegexSpec,
  sample: string,
  options: TrustCallOptions = {},
): Promise<boolean> {
  const route = TRUST_ROUTES.testValidator
  const parsed = testAnswer.safeParse(
    await trustCall(route, { ...options, body: { spec, content: sample, direction: 'output' } }),
  )
  if (!parsed.success) {
    throw new TrustUnreached(`${route.method} ${route.path} answered in another shape`)
  }
  return parsed.data.valid && parsed.data.result?.action === spec.action
}

/** Creates one validator. */
export async function createTrustValidator(
  validator: TrustValidatorSpec,
  options: TrustCallOptions = {},
): Promise<void> {
  await trustCall(TRUST_ROUTES.createValidator, {
    ...options,
    body: { name: validator.name, spec: validator.spec },
  })
}

/**
 * Deletes one validator by the `id` the list gave for it (a name answers 404); goes with the delete key, and throws
 * `TrustDeleteKeyMissing` without it.
 */
export async function deleteTrustValidator(
  id: string,
  options: TrustCallOptions = {},
): Promise<void> {
  await trustCall(TRUST_ROUTES.deleteValidator, { ...options, params: { id } })
}

/** The leg of the agent loop a content belongs to, as the trust layer names it. */
export type TrustDirection = 'input' | 'tool_input' | 'output' | 'tool_output'

/**
 * An enforcement event as `POST enforcement-events` takes it (`EnforcementEventRequest`, #2039): a block or a modify,
 * its leg, a masked marker that is never the content, the validator (the factory's policy) and a category.
 */
export type EnforcementRequest = {
  decision: 'block' | 'modify'
  direction: TrustDirection
  redacted: string
  validatorName: string
  category: string
}

/** Posts one enforcement event (#1960). The service answers `{ok: true}`, which the factory does not read. */
export async function postEnforcementEvent(
  event: EnforcementRequest,
  options: TrustCallOptions = {},
): Promise<void> {
  await trustCall(TRUST_ROUTES.enforcementEvents, { ...options, body: event })
}

/** The most events one read of the log answers, the document's maximum `limit`. */
export const ENFORCEMENT_LOG_LIMIT = 200

/** An event of the log: its validator (the policy, `unclassified` when it named none) and when it was recorded. */
const loggedEvent = z
  .object({ validatorName: z.string().min(1).nullable(), createdAt: z.string() })
  .transform((e) => ({ policy: e.validatorName ?? 'unclassified', at: Date.parse(e.createdAt) }))
const eventLogAnswer = z.union([
  z.array(loggedEvent),
  z.object({ events: z.array(loggedEvent) }).transform((a) => a.events),
])

/**
 * How many enforcement events the log holds per policy since `since`, read from `GET enforcement-events`. The service
 * takes no time filter and answers the newest `ENFORCEMENT_LOG_LIMIT` events: those recorded before `since` are left out.
 */
export async function readEnforcementCounts(
  since: Date,
  options: TrustCallOptions = {},
): Promise<Record<string, number>> {
  const route = TRUST_ROUTES.enforcementEventLog
  const parsed = eventLogAnswer.safeParse(
    await trustCall(route, { ...options, query: { limit: String(ENFORCEMENT_LOG_LIMIT) } }),
  )
  if (!parsed.success) {
    throw new TrustUnreached(`${route.method} ${route.path} answered in another shape`)
  }
  const counts: Record<string, number> = {}
  for (const { policy, at } of parsed.data) {
    if (!(at >= since.getTime())) continue
    counts[policy] = (counts[policy] ?? 0) + 1
  }
  return counts
}

/**
 * A message of a conversation as `POST conversations` takes it (#1959, #1961): `user` or `agent`, its text (redacted
 * before it is built), its place in the conversation from 1, and what else the factory knows of it (`at`, when it was
 * said; `kind: 'tool'` for a tool call or its result, which the document has no role for).
 */
export type TrustConversationMessage = {
  role: 'user' | 'agent'
  content: string
  seq: number
  metadata?: Record<string, string>
}

/**
 * One finished conversation as `POST conversations` takes it (#1961): the document's body is strict and accepts only
 * these fields. `source` and `externalId` together are the key a re-ingest updates, so both are stable per
 * conversation: `source` is always `loopfactory` and `externalId` is `loopfactory:<source>:<id>`, the id the trust
 * layer's findings name back. Messages oldest first.
 */
export type TrustConversation = {
  source: 'loopfactory'
  externalId: string
  startedAt: string
  messages: TrustConversationMessage[]
}

/** Sends one conversation to the observation plane. The caller has redacted every text in it. */
export async function sendTrustConversation(
  conversation: TrustConversation,
  options: TrustCallOptions = {},
): Promise<void> {
  await trustCall(TRUST_ROUTES.sendConversation, { ...options, body: conversation })
}

/** A list the service answers bare, or under one field (`{ violations: [...] }`). */
function listOf(answer: unknown, field: string): unknown[] | undefined {
  if (Array.isArray(answer)) return answer
  if (answer && typeof answer === 'object') {
    const inner =
      (answer as Record<string, unknown>)[field] ?? (answer as Record<string, unknown>).items
    if (Array.isArray(inner)) return inner
  }
  return undefined
}

const text = z.union([z.string(), z.number().transform(String)])

const violationAnswer = z
  .object({
    id: text.optional(),
    conversationId: z.string().optional(),
    conversation_id: z.string().optional(),
    policy: z.string().optional(),
    validator: z.string().optional(),
    rule: z.string().optional(),
    severity: z.string().optional(),
    blocked: z.boolean().optional(),
    at: z.string().optional(),
    createdAt: z.string().optional(),
    created_at: z.string().optional(),
  })
  .transform((v) => ({
    id: v.id ?? '',
    conversationId: v.conversationId ?? v.conversation_id ?? null,
    policy: v.policy ?? v.validator ?? v.rule ?? '',
    severity: v.severity ?? null,
    blocked: v.blocked ?? null,
    at: v.at ?? v.createdAt ?? v.created_at ?? null,
  }))

/** A policy violation as the factory reads it: never the text that broke the policy. */
export type TrustViolation = z.output<typeof violationAnswer>

const themeAnswer = z
  .object({
    name: z.string().optional(),
    label: z.string().optional(),
    theme: z.string().optional(),
    count: z.number().optional(),
    conversations: z.number().optional(),
  })
  .transform((t) => ({
    name: t.name ?? t.label ?? t.theme ?? '',
    count: t.count ?? t.conversations ?? 0,
  }))

export type TrustTheme = z.output<typeof themeAnswer>

/** What `GET trends` answers for one signal (`TrendSeries`): zero-filled UTC buckets, each a total and its labels. */
const trendSeries = z.object({
  buckets: z.array(
    z.object({
      bucket: z.string(),
      total: z.number(),
      byLabel: z.record(z.string(), z.number()),
    }),
  ),
})

/**
 * One day of the trends the panel shows: the policy violations recorded that day and the intents found in it. The
 * service answers no sentiment score and no conversation count, so those are null.
 */
export type TrustTrend = {
  period: string
  conversations: number | null
  violations: number | null
  sentiment: number | null
  intents: Record<string, number>
}

/** How many days of trends the panel reads. */
export const TRUST_TRENDS_DAYS = 30

async function readList<T>(
  route: TrustRoute,
  field: string,
  item: z.ZodType<T>,
  options: TrustCallOptions,
): Promise<T[]> {
  const list = listOf(await trustCall(route, options), field)
  const parsed = list === undefined ? undefined : z.array(item).safeParse(list)
  if (!parsed?.success) {
    throw new TrustUnreached(`${route.method} ${route.path} answered in another shape`)
  }
  return parsed.data
}

/** The policy violations the trust layer recorded in the workspace's conversations (#1959). */
export const readTrustViolations = (options: TrustCallOptions = {}): Promise<TrustViolation[]> =>
  readList(TRUST_ROUTES.policyViolations, 'violations', violationAnswer, options)

/** The themes the trust layer found in the workspace's conversations (#1959). */
export const readTrustThemes = (options: TrustCallOptions = {}): Promise<TrustTheme[]> =>
  readList(TRUST_ROUTES.themes, 'themes', themeAnswer, options)

async function readTrendSeries(
  signal: 'policy-violations' | 'intent',
  from: Date,
  to: Date,
  options: TrustCallOptions,
) {
  const route = TRUST_ROUTES.trends
  const query = { signal, granularity: 'day', from: from.toISOString(), to: to.toISOString() }
  const parsed = trendSeries.safeParse(await trustCall(route, { ...options, query }))
  if (!parsed.success) {
    throw new TrustUnreached(`${route.method} ${route.path} answered in another shape`)
  }
  return parsed.data.buckets
}

/**
 * Policy violations and intents per day over the last `TRUST_TRENDS_DAYS` days in the workspace's conversations
 * (#1959): two reads of `GET trends`, one per signal, joined by day.
 */
export async function readTrustTrends(options: TrustCallOptions = {}): Promise<TrustTrend[]> {
  const to = options.now ?? new Date()
  const from = new Date(to.getTime() - TRUST_TRENDS_DAYS * 24 * 60 * 60 * 1000)
  const [violations, intents] = await Promise.all([
    readTrendSeries('policy-violations', from, to, options),
    readTrendSeries('intent', from, to, options),
  ])
  const days = new Map<string, TrustTrend>()
  const day = (bucket: string) => {
    const period = bucket.slice(0, 10)
    const known = days.get(period)
    if (known) return known
    const fresh: TrustTrend = {
      period,
      conversations: null,
      violations: null,
      sentiment: null,
      intents: {},
    }
    days.set(period, fresh)
    return fresh
  }
  for (const b of violations) day(b.bucket).violations = b.total
  for (const b of intents) day(b.bucket).intents = b.byLabel
  return [...days.values()].sort((a, b) => a.period.localeCompare(b.period))
}
