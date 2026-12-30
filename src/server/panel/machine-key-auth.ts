import { AuthRequiredError } from 'loopzero/server/auth'

import type { MachineKeyScope } from '../../shared/panel'

import {
  CHAT_AGENT_PATH,
  keyMatches,
  looksLikeKey,
  scopeCovers,
  scopeRefusal,
  stateOf,
  type StoredKey,
} from './machine-keys'

/**
 * Who a request carrying a machine key is (#1756). A key is read only from `Authorization: Bearer`, and only on
 * the panel's API and its assistants: never from a cookie or a query parameter, and never on a webhook, which has
 * bearers of its own. A key that is unknown, revoked or expired answers 401 from the next request. A key inside
 * its scope acts with the owner's rights for that request and is recorded by its name (`key:<name>`); a key
 * outside it is a subject every policy refuses with 403, naming the scope it lacks. On the chat's routes a key in
 * scope is itself, never the owner: the chat's policy admits it, its approvals belong to it alone, and its tools
 * check what its scope may do (#1815).
 */

/** Where a bearer key is read. */
const KEYED = /^\/api\/(?:panel|agents)(?:\/|$)/

export type MachineClaim = { id: number; name: string; scope: MachineKeyScope }

export type MachineSubject =
  | { id: 'owner'; role: 'owner'; actor: string; machine: MachineClaim }
  | { id: `key:${number}`; role: 'machine'; actor: string; machine: MachineClaim }
  | { id: `key:${number}`; role: 'machine'; actor: string; machine: MachineClaim; refusal: string }

export type KeyLookup = {
  /** The stored key a value hashes to, whatever its state. */
  find: (value: string) => Promise<StoredKey | undefined>
  /** Records that the key was used now. Never fatal. */
  touch: (id: number) => Promise<void>
}

type RequestLike = {
  url?: string
  method?: string
  headers?: Record<string, string | string[] | undefined> | Headers
}

function header(request: RequestLike, name: string): string | undefined {
  const headers = request.headers
  if (!headers) return undefined
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

/** The path of a request, normalised (dot segments resolved), without its query. */
export function pathOf(url: string | undefined): string {
  return new URL(url ?? '/', 'http://panel.invalid').pathname
}

/** The bearer a request carries, when it is on a keyed path. A query parameter is never read. */
export function bearerOf(request: RequestLike): string | undefined {
  if (!KEYED.test(pathOf(request.url))) return undefined
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header(request, 'authorization') ?? '')
  return match?.[1]
}

const refused = (why: string) => new AuthRequiredError(`machine key refused: ${why}`)

/**
 * The subject of a request with a machine key, or `null` when it carries none, so the cookie decides. Throws a 401
 * for a bearer that is not a live key; the error never holds the value.
 */
export async function machineSubject(
  request: RequestLike,
  lookup: KeyLookup,
  now: Date = new Date(),
  log: (line: string) => void = console.log,
): Promise<MachineSubject | null> {
  const value = bearerOf(request)
  if (value === undefined) return null
  if (!looksLikeKey(value)) throw refused('the bearer is not a machine key')
  let key: StoredKey | undefined
  try {
    key = await lookup.find(value)
  } catch {
    throw refused('the key could not be checked')
  }
  if (!key || !keyMatches(value, key.hash)) throw refused('the key is unknown')
  const state = stateOf(key, now)
  if (state !== 'active') throw refused(`the key ${key.name} is ${state}`)
  const method = (request.method ?? 'GET').toUpperCase()
  const path = pathOf(request.url)
  const machine: MachineClaim = { id: key.id, name: key.name, scope: key.scope }
  const actor = `key:${key.name}`
  const allowed = scopeCovers(key.scope, method, path)
  log(
    JSON.stringify({
      event: 'machine_key_request',
      key: key.name,
      scope: key.scope,
      method,
      path,
      allowed,
    }),
  )
  void lookup.touch(key.id).catch(() => {})
  if (allowed && CHAT_AGENT_PATH.test(path))
    return { id: `key:${key.id}`, role: 'machine', actor, machine }
  if (allowed) return { id: 'owner', role: 'owner', actor, machine }
  return {
    id: `key:${key.id}`,
    role: 'machine',
    actor,
    machine,
    refusal: scopeRefusal(key, method, path),
  }
}
