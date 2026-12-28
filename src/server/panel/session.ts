import { createHash, timingSafeEqual } from 'node:crypto'

import {
  checkThrottle,
  createSessionManager,
  createSessionManagerWeb,
  recordAttempt,
} from 'loopzero/server/auth'
import { InMemoryStore } from 'loopzero/server/rate-limit'

import type { PersonRole } from '../../shared/panel'

/**
 * Who the panel lets in: its one owner, who proves it with the token in `FACTORY_PANEL_TOKEN` or with an account
 * the environment names (`via` says which, for the record of a change), or a person on the owner's list (#1192),
 * with the role they signed in with. A person's cookie is never trusted alone: every request reads the list again
 * (`context.ts`), so a removal or a new role counts at the next request.
 */
export type PanelSession = { owner: true; via?: string } | { person: number; role: PersonRole }

/** A cookie that holds neither shape (an older one, a tampered one) is nobody. */
function parsed(session: unknown): PanelSession | null {
  if (typeof session !== 'object' || session === null) return null
  const s = session as Record<string, unknown>
  if (s.owner === true)
    return typeof s.via === 'string' ? { owner: true, via: s.via } : { owner: true }
  if (
    typeof s.person === 'number' &&
    Number.isInteger(s.person) &&
    (s.role === 'requester' || s.role === 'pm' || s.role === 'viewer')
  )
    return { person: s.person, role: s.role }
  return null
}

export const COOKIE = 'loopfactory_panel'
/** LoopZero reads `maxAge` in seconds, for the expiry it seals and for the cookie's `Max-Age`. */
const WEEK_SECONDS = 7 * 24 * 3600
export const MIN_SECRET = 32

function config(env: NodeJS.ProcessEnv) {
  const secret = env.FACTORY_PANEL_SECRET
  if (!secret || secret.length < MIN_SECRET) return undefined
  return { secret, cookieName: COOKIE, maxAge: WEEK_SECONDS }
}

type NodeRequest = Parameters<
  ReturnType<typeof createSessionManager<PanelSession>>['getSession']
>[0]

/** Reads the session cookie of a Node request, owner or person. Without a secret nobody is signed in. */
export async function sessionFromNodeRequest(
  request: NodeRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PanelSession | null> {
  const c = config(env)
  if (!c) return null
  return parsed(await createSessionManager<PanelSession>(c).getSession(request))
}

/** Whether a Node request carries the owner's session. A person on the list is never the owner. */
export async function ownerFromNodeRequest(
  request: NodeRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const session = await sessionFromNodeRequest(request, env)
  return session !== null && 'owner' in session
}

/** Compares in constant time, over hashes, so neither the length nor the content leaks. */
export function tokenMatches(given: string, expected: string | undefined): boolean {
  if (!expected || expected.length < MIN_SECRET) return false
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/**
 * Whether anyone can sign in: both the token and the secret are set and long enough. The login page
 * asks it before showing the form, and `login` refuses on the same test, so the two never disagree.
 */
export function loginConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const token = env.FACTORY_PANEL_TOKEN
  return config(env) !== undefined && token !== undefined && token.length >= MIN_SECRET
}

export const NOT_CONFIGURED =
  'the panel has no token or secret configured: set FACTORY_PANEL_TOKEN and FACTORY_PANEL_SECRET'

const attempts = new InMemoryStore()

export type LoginOutcome =
  { ok: true; headers: Headers } | { ok: false; status: 401 | 429 | 503; reason: string }

/**
 * Checks the token and, when it is right, issues the session cookie. The right token always signs
 * in, even after wrong ones, so nobody can lock the owner out by guessing. Wrong guesses are
 * counted per client, and after five that client's wrong guesses are refused for an hour.
 */
export async function login(
  token: string,
  client: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoginOutcome> {
  const c = config(env)
  if (!c || !loginConfigured(env)) return { ok: false, status: 503, reason: NOT_CONFIGURED }
  const identifier = createHash('sha256').update(client).digest('hex')
  const options = { store: attempts, identifier, maxAttempts: 5 }
  if (!tokenMatches(token, env.FACTORY_PANEL_TOKEN)) {
    const state = await checkThrottle(options)
    if (!state.allowed) return { ok: false, status: 429, reason: 'too many attempts, try later' }
    await recordAttempt(options, false)
    return { ok: false, status: 401, reason: 'wrong token' }
  }
  await recordAttempt(options, true)
  const headers = new Headers()
  await createSessionManagerWeb<PanelSession>(c).createSession(headers, {
    owner: true,
    via: 'token',
  })
  return { ok: true, headers }
}

export function logoutHeaders(env: NodeJS.ProcessEnv = process.env): Headers {
  const headers = new Headers()
  const c = config(env)
  if (c) createSessionManagerWeb<PanelSession>(c).destroySession(headers)
  return headers
}

/**
 * Who a session is for the routes: `{ id: 'owner', role: 'owner' }`, or `{ id: 'person:<id>', role, person }` for a
 * person the list still holds, with the role it holds now (never the one the cookie carries). A person the list no
 * longer holds is nobody, from the next request on, whatever the cookie's age. `actor` is what a change records.
 */
export async function subjectOfSession(
  session: PanelSession | null,
  personById: (id: number) => Promise<{ id: number; role: PersonRole } | null>,
): Promise<PanelSubject | null> {
  if (!session) return null
  if ('owner' in session)
    return { id: 'owner', role: 'owner', actor: `owner:${session.via ?? 'legacy'}` }
  const person = await personById(session.person)
  if (!person) return null
  return {
    id: `person:${person.id}`,
    role: person.role,
    person: person.id,
    actor: `person:${person.id}`,
  }
}

export type PanelSubject =
  | { id: 'owner'; role: 'owner'; actor: string }
  | { id: `person:${number}`; role: PersonRole; person: number; actor: string }
