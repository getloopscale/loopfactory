import { readTrustVersion } from '../trust/client'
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

/** All repositories share one in-flight read per minute: the answer is the same for each. */
export function cachedTrust(read: () => Promise<Facts>) {
  let cache: { until: number; facts: Promise<Facts> } | undefined
  return () => {
    if (!cache || cache.until <= Date.now()) cache = { until: Date.now() + 60_000, facts: read() }
    return cache.facts
  }
}

export const trustFacts = cachedTrust(() => readTrust(process.env, fetch))
