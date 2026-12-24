// The model providers of the panel's assistants, watched at their one seam: the fetch of each provider profile.
//
// The framework drops the provider's answer on the way to the page: a refusal for credit reaches the stream as
// `Anthropic API error: invalid_request (HTTP 400)` and the page as "An error occurred." (the SDK masks every code
// but a missing or malformed key by default). File-based agents cannot customize stream errors (getloopscale/loopzero#204),
// so the stream patch passes only fixed OpenRouter refusal classes for the current turn.
// Health also needs to see refusals from background agents without a UI stream. The profile's
// `transform.fetch` sees the response before the SDK reads it, so the factory classifies it there, keeps only that
// classification and hands the response on untouched. Nothing of the body, and never the key, is kept or logged.
// A key the provider refuses (#1137) is watched the same way: the judges, the drafter and the coordinator on
// OpenRouter failed for days with `auth_failed (HTTP 401)` and only the service log said so.
import type { Plugin } from 'loopzero-agents'
import { and, eq, like, lt, sql } from 'drizzle-orm'

import type { AssistProviderRefusal, AssistRefusalReason } from '../../shared/panel'
import { getDb, type Database } from '../db'
import { setting } from '../db/schema'
import { storedKey } from './provider-keys'

export const ASSIST_PROVIDER_KEY = 'assist.provider_refusal'

/**
 * The providers the factory watches: the assistants' default (`assistModel`) and OpenRouter, which the chat, the
 * guides, the coordinator, the readiness judge and the scorers run on.
 */
export const WATCHED_PROVIDERS = ['anthropic', 'openrouter'] as const

/**
 * Where a provider's refusal is kept: one row of `setting` for each provider, so an answer of one never clears the
 * refusal of another. Anthropic, watched first, keeps the key it always had.
 */
export const refusalKey = (provider: string) =>
  provider === 'anthropic' ? ASSIST_PROVIDER_KEY : `${ASSIST_PROVIDER_KEY}.${provider}`

/**
 * Anthropic refusing for the account's credit: `invalid_request_error` with "Your credit balance is too low to
 * access the Anthropic API", or a `billing_error`. Any other answer, a 400 among them, is not this one.
 */
export function isCreditRefusal(status: number, body: string): boolean {
  if (status !== 400 && status !== 402) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  const error = (parsed as { error?: { type?: unknown; message?: unknown } } | null)?.error
  if (error?.type === 'billing_error') return true
  return typeof error?.message === 'string' && /credit balance is too low/i.test(error.message)
}

/**
 * A provider refusing the key itself: HTTP 401, whatever the body says (OpenRouter's `User not found`,
 * Anthropic's `authentication_error`). A 403 is not this one: OpenRouter answers it for a moderated prompt.
 */
export const isAuthRefusal = (status: number): boolean => status === 401

/** What a refused call was refused for, or nothing for any other answer. */
export function refusalReason(status: number, body: string): AssistRefusalReason | null {
  if (isAuthRefusal(status)) return 'auth'
  return isCreditRefusal(status, body) ? 'credit' : null
}

/**
 * How many refusals of the key in a row, with no answer between them, before the provider counts as refusing it: a
 * single 401 can be a provider's hiccup, and a refused key fails every call after it. A refusal for credit counts
 * at once, as it always did.
 */
export const AUTH_REFUSALS_IN_FORCE = 3

/** The most assistants a refusal names; more than that are still counted, not named. */
export const ASSISTANTS_KEPT = 20

// A null generation is the environment default. Only the activation UUID ever
// reaches the store, never the SDK's resolved credential.
function modelAccount(provider: string) {
  return provider === 'anthropic' || provider === 'openrouter' || provider === 'openai'
    ? storedKey(provider)
    : undefined
}

/** Where the refusal is kept, so every process reads the same one. */
export type RefusalStore = {
  /** The provider refused `assistant` (its name, when it has one) for `reason` at `at`. */
  refused: (
    provider: string,
    at: Date,
    reason: AssistRefusalReason,
    assistant?: string,
    generation?: string | null,
  ) => Promise<void | false>
  /** The provider answered a call that started at `startedAt`: a refusal recorded before it is over. */
  accepted: (provider: string, startedAt: Date, generation?: string | null) => Promise<void>
}

function watchFailed(provider: string, error: unknown) {
  console.error(
    JSON.stringify({
      event: 'assist_provider_watch_failed',
      provider,
      error: error instanceof Error ? error.name : 'unknown',
    }),
  )
}

/**
 * The fetch of a watched provider: the call goes out as it came, the response comes back as it came, and on the
 * way the store learns whether the provider refused the key, refused for credit, or answered.
 */
export function watchedFetch(
  provider: string,
  store: RefusalStore,
  base: typeof fetch = fetch,
  now: () => Date = () => new Date(),
  assistant?: string,
  apiKey?: string,
): typeof fetch {
  // A turn may reuse this transport or construct another with its original key.
  // Bind once, and do not attribute an already superseded key to the new account.
  let generation: string | null
  try {
    const active = modelAccount(provider)
    if (active && apiKey !== undefined && active.key !== apiKey) return base
    generation = active?.id ?? null
  } catch (error) {
    // Failure to read the account disables the watch, never the model call.
    watchFailed(provider, error)
    return base
  }
  return async (input, init) => {
    const startedAt = now()
    const response = await base(input, init)
    try {
      if (response.ok) await store.accepted(provider, startedAt, generation)
      else {
        const reason =
          provider === 'openrouter' && response.status === 402
            ? 'credit'
            : refusalReason(response.status, await response.clone().text())
        if (reason) {
          if ((await store.refused(provider, now(), reason, assistant, generation)) === false)
            return response
          console.log(
            JSON.stringify({
              event: 'assist_provider_refused',
              provider,
              reason,
              ...(assistant ? { assistant } : {}),
            }),
          )
        }
      }
    } catch (error) {
      // The watch never fails the call: a store that is down only leaves the health page behind.
      watchFailed(provider, error)
    }
    return response
  }
}

/**
 * A provider's refusals since its last answer: why, since when, how many in a row and which assistants it refused.
 * A row written before `count` existed is one refusal; before `assistants`, it names none.
 */
export type StoredRefusal = {
  generation?: string
  provider: string
  reason: AssistRefusalReason
  since: string
  count?: number
  assistants?: string[]
}

const REASONS: readonly AssistRefusalReason[] = ['credit', 'auth']

/** A stored refusal as it was written, or nothing for anything unreadable. */
export function readStored(value: string | undefined): StoredRefusal | null {
  if (!value) return null
  try {
    const stored = JSON.parse(value) as Partial<StoredRefusal> | null
    if (typeof stored?.provider !== 'string') return null
    if (!REASONS.includes(stored.reason as AssistRefusalReason)) return null
    if (typeof stored.since !== 'string') return null
    const count = typeof stored.count === 'number' && stored.count > 0 ? stored.count : 1
    const assistants = Array.isArray(stored.assistants)
      ? stored.assistants.filter((a): a is string => typeof a === 'string')
      : []
    return {
      ...(typeof stored.generation === 'string' ? { generation: stored.generation } : {}),
      provider: stored.provider,
      reason: stored.reason as AssistRefusalReason,
      since: stored.since,
      count,
      assistants,
    }
  } catch {
    return null
  }
}

/**
 * The refusals after one more: the same reason counts one more in a row, keeps when it started and adds the
 * assistant; another reason starts over from this refusal, so a key refused after a refusal for credit (or the
 * other way round) is said as what it is now.
 */
export function nextRefusal(
  stored: StoredRefusal | null,
  provider: string,
  reason: AssistRefusalReason,
  at: Date,
  assistant?: string,
): StoredRefusal {
  const same = stored?.reason === reason ? stored : null
  const named = same?.assistants ?? []
  const add = assistant && !named.includes(assistant) && named.length < ASSISTANTS_KEPT
  return {
    provider,
    reason,
    since: same?.since ?? at.toISOString(),
    count: (same?.count ?? 0) + 1,
    assistants: add ? [...named, assistant] : named,
  }
}

/** Whether the refusals count as the provider refusing: a refused key only once it repeated. */
export const inForce = (stored: StoredRefusal): boolean =>
  stored.reason === 'credit' || (stored.count ?? 1) >= AUTH_REFUSALS_IN_FORCE

/**
 * The refusals kept in `setting`, one row per provider, as `nextRefusal` says, and `updated_at` moved to the latest.
 * An answer clears only its own provider's refusals, and only those recorded before its own call started, so an
 * older success never clears a newer refusal. Both hold the provider's lock, so two processes never lose a count.
 */
export function settingStore(db: () => Database = getDb): RefusalStore {
  return {
    async refused(provider, at, reason, assistant, generation) {
      const key = refusalKey(provider)
      return db().transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
        const active = modelAccount(provider)?.id
        if (generation !== undefined && generation !== (active ?? null)) return false as const
        const [row] = await tx.select().from(setting).where(eq(setting.key, key))
        const prior = readStored(row?.value)
        const value = JSON.stringify({
          ...nextRefusal(
            prior?.generation === active ? prior : null,
            provider,
            reason,
            at,
            assistant,
          ),
          generation: active,
        })
        await tx
          .insert(setting)
          .values({ key, value, updatedAt: at })
          .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: at } })
      })
    },
    async accepted(provider, startedAt, generation) {
      const key = refusalKey(provider)
      const ended = await db().transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
        if (generation !== undefined && generation !== (modelAccount(provider)?.id ?? null))
          return []
        return tx
          .delete(setting)
          .where(and(eq(setting.key, key), lt(setting.updatedAt, startedAt)))
          .returning({ value: setting.value })
      })
      if (ended.length > 0) {
        console.log(JSON.stringify({ event: 'assist_provider_accepted', provider }))
      }
    },
  }
}

/**
 * What the health page says of a stored refusal: nothing for anything unreadable, and nothing for a refused key
 * that has not repeated yet (`inForce`).
 */
export function parseRefusal(
  value: string | undefined,
  lastAt: Date | undefined,
): AssistProviderRefusal | null {
  const stored = readStored(value)
  if (!stored || !inForce(stored)) return null
  return {
    provider: stored.provider,
    reason: stored.reason,
    since: stored.since,
    lastAt: (lastAt ?? new Date(stored.since)).toISOString(),
    assistants: stored.assistants ?? [],
  }
}

/** The refusals in force, one per provider, oldest first: for the health page, the inbox and its pushes. */
export async function readRefusals(db: Database): Promise<AssistProviderRefusal[]> {
  const rows = await db
    .select()
    .from(setting)
    .where(like(setting.key, `${ASSIST_PROVIDER_KEY.replace(/_/g, '\\_')}%`))
  return rows
    .map((row) => parseRefusal(row.value, row.updatedAt ?? undefined))
    .filter((r): r is AssistProviderRefusal => r !== null)
    .sort((a, b) => a.since.localeCompare(b.since) || a.provider.localeCompare(b.provider))
}

/**
 * The provider plugins of an assistant: every builtin, with the watched ones' fetch wrapped. The plugin's profile
 * replaces the builtin of the same name for the run, so every assistant hands over the same one. `assistant` is
 * the name a refusal records it by; an assistant built without one is counted and not named.
 */
export function watchedProviders(
  plugins: Plugin[],
  store: RefusalStore = settingStore(),
  assistant?: string,
): Plugin[] {
  return plugins.map((plugin) => {
    if (plugin.kind !== 'model-provider') return plugin
    const provider = plugin.profile.name
    if (!(WATCHED_PROVIDERS as readonly string[]).includes(provider)) return plugin
    const own = plugin.profile.transform
    return {
      ...plugin,
      profile: {
        ...plugin.profile,
        transform: {
          ...own,
          fetch: (ctx) =>
            watchedFetch(provider, store, own?.fetch?.(ctx), undefined, assistant, ctx.apiKey),
        },
      },
    }
  })
}

export async function clearProviderRefusal(db: Database, provider: string, replayId?: string) {
  const key = refusalKey(provider)
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
  if (replayId) {
    const [row] = await db.select().from(setting).where(eq(setting.key, key))
    if (readStored(row?.value)?.generation === replayId) return
  }
  await db.delete(setting).where(eq(setting.key, key))
}
