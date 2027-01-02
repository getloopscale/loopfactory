import { ENFORCEMENT_LOG_LIMIT, readEnforcementCounts, readTrustVersion } from '../trust/client'
import {
  TRUST_BASE_VARIABLE,
  TRUST_ROUTES,
  trustBase,
  trustUrl,
  type TrustEnv,
} from '../trust/contract'

import { readOf, triedOf, triedText, unread, type DoctorFacts } from './doctor'
import { ownMessage as message } from './error-message'

type Facts = DoctorFacts['trust']
type EventFacts = DoctorFacts['trustEvents']

/** How far back the doctor counts enforcement events. */
export const TRUST_EVENTS_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Which build of the LoopScale trust layer answers behind the Console (#1955), for the repository doctor: one
 * `GET version` through `TRUST_ROUTES` with the console key. Undefined when the trust layer is off. A Console that
 * does not answer, or an answer that names no build, is a fact that was not read, with the URL tried.
 */
export async function readTrust(env: TrustEnv, request: typeof fetch): Promise<Facts> {
  let base: string | undefined
  try {
    base = trustBase(env)
  } catch (error) {
    const what = triedOf('trust', { urls: TRUST_BASE_VARIABLE })
    return unread(triedText(what), message(error), what)
  }
  if (!base) return readOf(undefined)
  const what = triedOf('trust', { urls: trustUrl(base, TRUST_ROUTES.version) })
  try {
    const { name, build, gitSha } = await readTrustVersion({ env, send: request })
    return readOf({ name, build, gitSha })
  } catch (error) {
    return unread(triedText(what), message(error), what)
  }
}

/**
 * How many enforcement events the trust layer logged in the last day, per policy (#1960), for the repository doctor:
 * one `GET enforcement-events?limit=` through `TRUST_ROUTES`, the newest events, of which those of the last day count. Undefined when the trust layer is off; a read that
 * fails is a fact that was not read, with the URL tried and why.
 */
export async function readTrustEvents(
  env: TrustEnv,
  request: typeof fetch,
  now: Date = new Date(),
): Promise<EventFacts> {
  let base: string | undefined
  try {
    base = trustBase(env)
  } catch (error) {
    const what = triedOf('trust_events', { urls: TRUST_BASE_VARIABLE })
    return unread(triedText(what), message(error), what)
  }
  if (!base) return readOf(undefined)
  const since = new Date(now.getTime() - TRUST_EVENTS_WINDOW_MS)
  const what = triedOf('trust_events', {
    urls: trustUrl(
      base,
      TRUST_ROUTES.enforcementEventLog,
      {},
      { limit: String(ENFORCEMENT_LOG_LIMIT) },
    ),
  })
  try {
    return readOf({ counts: await readEnforcementCounts(since, { env, send: request, now }) })
  } catch (error) {
    return unread(triedText(what), message(error), what)
  }
}

/** All repositories share one in-flight read per minute: the answer is the same for each. */
export function cachedTrust<F>(read: () => Promise<F>) {
  let cache: { until: number; facts: Promise<F> } | undefined
  return () => {
    if (!cache || cache.until <= Date.now()) cache = { until: Date.now() + 60_000, facts: read() }
    return cache.facts
  }
}

export const trustFacts = cachedTrust(() => readTrust(process.env, fetch))

export const trustEventsFacts = cachedTrust(() => readTrustEvents(process.env, fetch))
