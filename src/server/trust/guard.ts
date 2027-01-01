/**
 * The trust layer's inline guard over every text the factory publishes (#1956): a pull request's title and body, a
 * comment, a review, an issue, a release's notes. The text the caller already passed through `plain()` and
 * `redactSecrets` goes to `POST guard` with `direction: "output"`:
 *
 * - `allow` answers the text as it was, and `modify` the rewritten text the guard answered;
 * - 422 `POLICY_BLOCKED` throws `GuardBlocked`, naming the policy and the reason, never the text: nothing is posted.
 *   Its message holds only the policy, as a plain name: the reason is the guard's own words, so it is kept in the
 *   detail a step records (`blockDetail`) and never in a message the factory classifies (`retryableFailure`,
 *   `pauseAfter`);
 * - anything else (no answer, a rate limit, another status or shape) throws `GuardUnreached`: nothing is posted, and
 *   the step is retried like a GitHub outage (`retryableFailure` reads it as the environment's).
 *
 * With the trust layer off the text passes as it is and nothing is called. This is the only module that calls the
 * guard; the writers of `github/pulls.ts`, `github/issues-api.ts` and `linear/source.ts` call it before they post
 * (`guard-coverage.test.ts`).
 */

import { redactSecrets } from '../factory/transcript'

import { trustAnswer, TrustRateLimited, TrustUnreached } from './client'
import { TRUST_ROUTES, trustBase, type TrustEnv } from './contract'

/** Passes a text to publish through the guard and answers what may be posted. Throws when nothing may be. */
export type OutputGuard = (text: string) => Promise<string>

/** How `GuardUnreached` starts its message; `shared/panel.ts` reads it as a failure of the environment. */
export const GUARD_UNREACHED = "the trust layer's guard was not reached"

/** How `GuardBlocked` starts its message; `shared/panel.ts` reads it as work for the owner, never an outage. */
export const GUARD_BLOCKED = 'the trust layer blocked this post under the policy'

/** How a policy is named: one plain word. Any other name is kept as `unnamed`. */
const POLICY_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/

/** What the factory keeps of a post the guard stopped: never the text. */
export type GuardRecord =
  | { outcome: 'blocked'; at: string; policy: string; reason: string }
  | { outcome: 'unreached'; at: string; error: string }

/** The guard refused the text under a policy of the tenant. Nothing was posted. */
export class GuardBlocked extends Error {
  constructor(
    readonly policy: string,
    readonly reason: string,
  ) {
    super(`${GUARD_BLOCKED} ${policy}`)
    this.name = 'GuardBlocked'
  }
}

/** The guard gave no answer the factory reads. Nothing was posted. */
export class GuardUnreached extends Error {
  constructor(why: string) {
    super(`${GUARD_UNREACHED}: ${why}`)
    this.name = 'GuardUnreached'
  }
}

export type GuardOptions = {
  env?: TrustEnv
  send?: typeof fetch
  now?: () => Date
  /** Keeps what the guard stopped; the `setting` row of `guard-store.ts` by default. */
  record?: (record: GuardRecord) => Promise<void>
}

const REASON_MAX = 200

/** A word of the guard's answer, cut and without a secret, and without the text it judged. */
function cleanWord(value: unknown, text: string, max: number): string {
  if (typeof value !== 'string') return ''
  const one = redactSecrets(value).replace(/\s+/g, ' ').trim().slice(0, max)
  return text.length >= 8 && one.includes(text.trim()) ? '' : one
}

async function recordInStore(record: GuardRecord): Promise<void> {
  const [{ getDb }, { recordGuard }] = await Promise.all([import('../db'), import('./guard-store')])
  await recordGuard(getDb(), record)
}

async function keep(options: GuardOptions, record: GuardRecord): Promise<void> {
  console.log(JSON.stringify({ event: `trust_guard_${record.outcome}`, ...record }))
  try {
    await (options.record ?? recordInStore)(record)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(JSON.stringify({ event: 'trust_guard_record_failed', error: reason }))
  }
}

type Answer =
  | { kind: 'post'; text: string }
  | { kind: 'blocked'; policy: string; reason: string }
  | { kind: 'unreached'; why: string }

function readAnswer(status: number, body: unknown, text: string): Answer {
  const answer = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  if (status === 422) {
    if (answer.code === 'POLICY_BLOCKED') {
      const named = typeof answer.policy === 'string' && POLICY_NAME.test(answer.policy)
      const policy = named ? (answer.policy as string) : 'unnamed'
      return { kind: 'blocked', policy, reason: cleanWord(answer.reason, text, REASON_MAX) }
    }
    return { kind: 'unreached', why: 'it answered 422 without a policy it blocked under' }
  }
  if (answer.action === 'allow') return { kind: 'post', text }
  // The recorded document answers the rewrite as `modified` (#2039); `content` is what an older guard answered.
  if (answer.action === 'modify') {
    const rewritten = typeof answer.modified === 'string' ? answer.modified : answer.content
    if (typeof rewritten === 'string') return { kind: 'post', text: rewritten }
  }
  return { kind: 'unreached', why: `it answered ${status} in another shape` }
}

function whyUnreached(error: unknown): string {
  if (error instanceof TrustRateLimited) return `it answered ${error.status} for its rate limit`
  // A refusal's message may quote the answer, and the answer may quote the text: only its status is kept.
  if (error instanceof TrustUnreached && error.status !== undefined) {
    return `it answered ${error.status}`
  }
  return error instanceof Error ? error.message : String(error)
}

/** The guard over the given configuration: the identity with the trust layer off. */
export function outputGuard(options: GuardOptions = {}): OutputGuard {
  return async (text) => {
    const env = options.env ?? process.env
    const now = () => (options.now ?? (() => new Date()))().toISOString()
    let answer: Answer
    try {
      if (!trustBase(env)) return text
      if (!text) return text
      const { status, body } = await trustAnswer(TRUST_ROUTES.guard, {
        env,
        send: options.send,
        body: { direction: 'output', content: text },
        accept: TRUST_ROUTES.guard.refusals,
      })
      answer = readAnswer(status, body, text)
    } catch (error) {
      answer = { kind: 'unreached', why: whyUnreached(error) }
    }
    if (answer.kind === 'post') return answer.text
    if (answer.kind === 'blocked') {
      const { policy, reason } = answer
      await keep(options, { outcome: 'blocked', at: now(), policy, reason })
      throw new GuardBlocked(policy, reason)
    }
    const failure = new GuardUnreached(answer.why)
    await keep(options, { outcome: 'unreached', at: now(), error: failure.message })
    throw failure
  }
}

/** The guard over the factory's own configuration (`FACTORY_TRUST_*`), read at each call. */
export const guardOutput: OutputGuard = (text) => outputGuard()(text)

/** What a failed step records of a blocked post: the policy and the reason, never the text. */
export function blockDetail(error: unknown): {
  policyBlocked?: { policy: string; reason: string }
} {
  return error instanceof GuardBlocked
    ? { policyBlocked: { policy: error.policy, reason: error.reason } }
    : {}
}
