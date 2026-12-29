import { createSessionManager, createSessionManagerWeb } from 'loopzero/server/auth'

import type { PersonRole } from '../../shared/panel'

/**
 * Who the panel lets in: its one owner, who proves it with an account the environment names (`via` is that
 * account, `<provider>:<account>`, for the record of a change), or a person on the owner's list (#1192), with the
 * role they signed in with. A person's cookie is never trusted alone: every request reads the list again
 * (`context.ts`), so a removal or a new role counts at the next request. The shared token login is gone (#1756):
 * `FACTORY_PANEL_TOKEN` is not read, and a machine signs in with a key of its scope (`machine-key-auth.ts`).
 */
export type PanelSession = { owner: true; via: string } | { person: number; role: PersonRole }

/** The account an owner's cookie must name: `<provider>:<account>`, which the shared token never wrote. */
const ACCOUNT_VIA = /^[a-z]+:.+$/

/** Whether an owner's cookie names the account that proved it, the only owner cookie the panel still trusts. */
export function namesAccount(via: unknown): via is string {
  return typeof via === 'string' && ACCOUNT_VIA.test(via)
}

/**
 * A cookie that holds neither shape (an older one, a tampered one) is nobody. An owner's cookie that the token
 * login wrote (`via: 'token'`) or that names no account is nobody too, so the token's sessions end with it.
 */
function parsed(session: unknown): PanelSession | null {
  if (typeof session !== 'object' || session === null) return null
  const s = session as Record<string, unknown>
  if (s.owner === true) return namesAccount(s.via) ? { owner: true, via: s.via } : null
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
  if ('owner' in session) return { id: 'owner', role: 'owner', actor: `owner:${session.via}` }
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
