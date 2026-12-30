import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import {
  MACHINE_KEY_MAX_DAYS,
  MACHINE_KEY_SCOPES,
  type MachineKeyScope,
  type MachineKeyView,
} from '../../shared/panel'

/**
 * The machine keys of the panel (#1756), with nothing of the database: how a key is made and recognised, and the
 * closed list of what each scope reaches. A key is `lfk_` and 32 random bytes in base64url; only its sha256 is
 * stored, and a key given is compared with the stored hash in constant time.
 */

export const KEY_PREFIX = 'lfk_'
export const KEY_BYTES = 32
const KEY_SHAPE = /^lfk_[A-Za-z0-9_-]{43}$/
const DAY_MS = 24 * 3600 * 1000

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/** Whether a key given matches a stored hash, compared in constant time over the hashes. */
export function keyMatches(given: string, storedHash: string): boolean {
  const a = Buffer.from(hashKey(given), 'hex')
  const b = Buffer.from(storedHash, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Whether a text has the shape of a machine key, so a bearer of another kind is never looked up. */
export function looksLikeKey(value: string): boolean {
  return KEY_SHAPE.test(value)
}

export class MachineKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MachineKeyError'
  }
}

export type NewMachineKey = { name: string; scope: MachineKeyScope; days: number }

/** What a store keeps of a new key: its hash and never its value. */
export type MachineKeyRow = {
  name: string
  scope: MachineKeyScope
  hash: string
  createdBy: string
  expiresAt: Date
}

/**
 * Makes a key: its value, to show once, and the row to store, which holds only the hash. Refuses a name that is
 * empty or too long, a scope outside the list and an expiry outside 1 to 90 days.
 */
export function mintKey(
  input: NewMachineKey,
  createdBy: string,
  now: Date = new Date(),
): { key: string; row: MachineKeyRow } {
  const name = input.name.trim()
  if (!/^[\w .:@/-]{1,80}$/.test(name))
    throw new MachineKeyError(
      'a key needs a name of 1 to 80 letters, digits, spaces or . _ : @ / -',
    )
  if (!(MACHINE_KEY_SCOPES as readonly string[]).includes(input.scope))
    throw new MachineKeyError(`a key's scope is one of ${MACHINE_KEY_SCOPES.join(', ')}`)
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > MACHINE_KEY_MAX_DAYS)
    throw new MachineKeyError(`a key expires in 1 to ${MACHINE_KEY_MAX_DAYS} days`)
  const key = KEY_PREFIX + randomBytes(KEY_BYTES).toString('base64url')
  return {
    key,
    row: {
      name,
      scope: input.scope,
      hash: hashKey(key),
      createdBy,
      expiresAt: new Date(now.getTime() + input.days * DAY_MS),
    },
  }
}

export type StoredKey = {
  id: number
  name: string
  scope: MachineKeyScope
  hash: string
  createdAt: Date
  expiresAt: Date
  revokedAt: Date | null
  lastUsedAt: Date | null
}

export function stateOf(key: StoredKey, now: Date = new Date()): MachineKeyView['state'] {
  if (key.revokedAt) return 'revoked'
  return key.expiresAt.getTime() <= now.getTime() ? 'expired' : 'active'
}

/** A key as the panel lists it: no value and no hash. */
export function viewOf(key: StoredKey, now: Date = new Date()): MachineKeyView {
  return {
    id: key.id,
    name: key.name,
    scope: key.scope,
    createdAt: key.createdAt.toISOString(),
    expiresAt: key.expiresAt.toISOString(),
    revokedAt: key.revokedAt?.toISOString() ?? null,
    lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
    state: stateOf(key, now),
  }
}

type Rule = { methods: readonly string[] | 'read' | 'any'; path: RegExp }

const READ = ['GET', 'HEAD']
const WRITE = ['POST', 'PUT', 'PATCH', 'DELETE']
const ID = '\\d+'
const SEGMENT = '[^/]+'

/** What no key reaches, whatever its scope: the keys themselves and every way of signing in or out. */
const NEVER = [
  /^\/api\/panel\/machine-keys(?:\/|$)/,
  /^\/api\/panel\/(?:login|logout)(?:\/|$)/,
  /^\/api\/panel\/auth(?:\/|$)/,
  /^\/api\/panel\/(?:claude|codex)\/login(?:\/|$)/,
]

const path = (pattern: string) => new RegExp(`^${pattern}$`)

/**
 * The closed list of what each scope reaches, as methods and paths. `self_deploy_gate` reads the board and a task.
 * `release_check` reads the panel and makes the changes a round's journeys and canary make: a job, a repository's
 * settings and the proof of its checks, the actions on a task, a finding, the setup assistants and the panel's chat
 * (#1816), whose every change asks for approval and is one of the actions above, and the business board: its reads
 * and the answer to an agent's question (#1859). `operator` reaches the whole panel API, the business board's
 * included.
 */
export const SCOPE_RULES: Record<MachineKeyScope, readonly Rule[]> = {
  self_deploy_gate: [
    { methods: READ, path: path('/api/panel/tasks') },
    { methods: READ, path: path(`/api/panel/tasks/${ID}`) },
  ],
  release_check: [
    { methods: 'read', path: /^\/api\/panel(?:\/|$)/ },
    { methods: WRITE, path: path('/api/panel/jobs') },
    // A repository's settings and the proof of its checks: what the setup journey and the canary save, nothing
    // else of it (no recipe approval, no repair, no undo).
    { methods: ['PUT'], path: path(`/api/panel/repositories/${SEGMENT}/${SEGMENT}`) },
    { methods: ['POST'], path: path(`/api/panel/repositories/${SEGMENT}/${SEGMENT}/checks/prove`) },
    {
      methods: WRITE,
      path: path(
        `/api/panel/tasks/${ID}/(?:approve|release|resolve|retry|messages|changes|merge-base)`,
      ),
    },
    { methods: WRITE, path: path(`/api/panel/findings/${ID}/resolve`) },
    // The business board (#1859): what it shows, and the answer to the question a task waits on; nothing else of it
    // (no priority, review, plan or claim).
    { methods: 'read', path: /^\/api\/requests(?:\/|$)/ },
    { methods: ['POST'], path: path(`/api/requests/${ID}/answer`) },
    { methods: ['POST'], path: path('/api/agents/(?:assist|assist-setup)') },
    // The chat on the home page, on either model (#1816): a turn, the approval of the change it asks for (opening
    // an issue is one), and the reconnect to a run's stream.
    { methods: ['POST'], path: path('/api/agents/(?:chat|chat-codex)') },
    { methods: ['POST'], path: path(`/api/agents/(?:chat|chat-codex)/approve/${SEGMENT}`) },
    { methods: READ, path: path(`/api/agents/(?:chat|chat-codex)/runs/${SEGMENT}/stream`) },
  ],
  operator: [{ methods: 'any', path: /^\/api\/(?:panel|requests)(?:\/|$)/ }],
}

/** The order a refusal names a scope in: the narrowest that would allow the request. */
const NARROWEST: readonly MachineKeyScope[] = ['self_deploy_gate', 'release_check', 'operator']

function allows(rule: Rule, method: string): boolean {
  if (rule.methods === 'any') return true
  if (rule.methods === 'read') return READ.includes(method)
  return rule.methods.includes(method)
}

/** Whether a scope reaches a request, by its method and its path (no query). */
export function scopeCovers(scope: MachineKeyScope, method: string, pathname: string): boolean {
  if (NEVER.some((pattern) => pattern.test(pathname))) return false
  const m = method.toUpperCase()
  return SCOPE_RULES[scope].some((rule) => allows(rule, m) && rule.path.test(pathname))
}

/** The narrowest scope that reaches a request, or `undefined` when only the owner's own session does. */
export function neededScope(method: string, pathname: string): MachineKeyScope | undefined {
  return NARROWEST.find((scope) => scopeCovers(scope, method, pathname))
}

/** Why a key is refused a request, naming the scope it lacks. */
export function scopeRefusal(
  key: { name: string; scope: MachineKeyScope },
  method: string,
  pathname: string,
): string {
  const needed = neededScope(method, pathname)
  return needed
    ? `the key ${key.name} has the scope ${key.scope} and lacks the scope ${needed}`
    : `the key ${key.name} has the scope ${key.scope}; only the owner signed in with an account may do this`
}
