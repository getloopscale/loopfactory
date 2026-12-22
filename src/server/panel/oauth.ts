import { createHash } from 'node:crypto'
import {
  defineAccess,
  signInCallback,
  type AccessSession,
  type SignInIdentity,
} from 'loopzero-auth-access'
import { github } from 'loopzero-auth-github'
import { google } from 'loopzero-auth-google'
import { createSessionManager, createSessionManagerWeb } from 'loopzero/server/auth'
import { Auth, type AuthProvider, type SessionManager } from 'loopzero-sdk/server/auth'

import type { PersonRole } from '../../shared/panel'

import { COOKIE, MIN_SECRET, type PanelSession } from './session'

/**
 * How sign-in reads the owner's list of people (#1192): the person an account is, by provider and normalized
 * account (the numeric GitHub id as text, the lower-case Google address), or null. A read that throws refuses the
 * sign-in, so a list that cannot be read lets nobody but the owner in.
 */
export type PeopleLookup = {
  byAccount(
    provider: 'github' | 'google',
    account: string,
  ): Promise<{ id: number; role: PersonRole } | null>
  byId(id: number): Promise<{ id: number; role: PersonRole } | null>
}

/** The list in the database, loaded only when a sign-in needs it, so importing this module never connects. */
const storedPeople: PeopleLookup = {
  async byAccount(provider, account) {
    const [{ getDb }, { personByAccount }] = await Promise.all([
      import('../db'),
      import('./people'),
    ])
    return personByAccount(getDb(), provider, account)
  },
  async byId(id) {
    const [{ getDb }, { personById }] = await Promise.all([import('../db'), import('./people')])
    return personById(getDb(), id)
  },
}

/** The account an identity is stored under on the list. A Google address counts only when Google verified it. */
function accountOf(identity: SignInIdentity): string | null {
  if (identity.provider === 'github') return String(identity.id)
  return identity.emailVerified ? identity.email.trim().toLowerCase() : null
}

/** The providers the panel can sign its owner, and the people on its list, in with. */
export const OAUTH_PROVIDERS = ['github', 'google'] as const
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number]

const WEEK_SECONDS = 7 * 24 * 3600

/** Splits a comma separated list, dropping blanks. */
function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

/**
 * The accounts that sign in as the owner. GitHub accounts are numeric ids, never logins, because a
 * login freed by a rename can be taken by someone else. A value that is not a positive integer throws,
 * so a typo never leaves the list silently empty.
 */
export function ownerAccounts(env: NodeJS.ProcessEnv) {
  const ids = list(env.FACTORY_OWNER_GITHUB_IDS).map((id) => {
    if (!/^\d+$/.test(id))
      throw new Error(`FACTORY_OWNER_GITHUB_IDS: "${id}" is not a numeric GitHub id`)
    return Number(id)
  })
  const emails = list(env.FACTORY_OWNER_GOOGLE_EMAILS).map((email) => email.toLowerCase())
  return { github: ids, google: emails }
}

type Credentials = { clientId: string; clientSecret: string }

function credentials(env: NodeJS.ProcessEnv, provider: OAuthProvider): Credentials | undefined {
  const clientId =
    provider === 'github'
      ? env.FACTORY_GITHUB_OAUTH_CLIENT_ID?.trim() || env.GITHUB_APP_CLIENT_ID?.trim()
      : env.FACTORY_GOOGLE_OAUTH_CLIENT_ID?.trim()
  const clientSecret = (
    provider === 'github'
      ? env.FACTORY_GITHUB_OAUTH_CLIENT_SECRET
      : env.FACTORY_GOOGLE_OAUTH_CLIENT_SECRET
  )?.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : undefined
}

/** The panel's public address, which both providers send the browser back to. */
function panelUrl(env: NodeJS.ProcessEnv): URL | undefined {
  const raw = env.FACTORY_PANEL_URL?.trim()
  if (!raw) return undefined
  const url = new URL(raw)
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')
    throw new Error(`FACTORY_PANEL_URL must be https outside localhost, got ${url.origin}`)
  return url
}

/**
 * The providers that can sign the owner in: each needs its client credentials, the panel's address,
 * the panel's session secret and at least one owner account of its own kind. A provider with no owner
 * of its kind would refuse everyone, so it is not offered.
 */
export function enabledProviders(env: NodeJS.ProcessEnv = process.env): OAuthProvider[] {
  const secret = env.FACTORY_PANEL_SECRET
  if (!secret || secret.length < MIN_SECRET || !panelUrl(env)) return []
  const owners = ownerAccounts(env)
  return OAUTH_PROVIDERS.filter(
    (provider) => credentials(env, provider) && owners[provider].length > 0,
  )
}

export function callbackUrl(env: NodeJS.ProcessEnv, provider: OAuthProvider): string {
  const base = panelUrl(env)
  if (!base) throw new Error('FACTORY_PANEL_URL is not set')
  return new URL(`/api/panel/auth/${provider}/callback`, base).href
}

/**
 * The panel keeps one cookie whatever proved who: `{ owner: true }`, the same the token writes, so
 * `ownerFromNodeRequest` and every `ownerOnly` route need no change, or `{ person, role }` for a person on the
 * owner's list (#1192). A member session is written only for a person the list still holds, with the role it
 * holds now.
 */
export function panelSessions(
  secret: string,
  people: PeopleLookup = storedPeople,
): SessionManager<AccessSession> {
  const options = { secret, cookieName: COOKIE, maxAge: WEEK_SECONDS }
  const node = createSessionManager<PanelSession>(options)
  const web = createSessionManagerWeb<PanelSession>(options)
  const access = (session: PanelSession | null): AccessSession | null => {
    if (!session) return null
    if ('owner' in session) return session.owner === true ? { kind: 'owner' } : null
    return Number.isInteger(session.person)
      ? { kind: 'member', memberId: String(session.person) }
      : null
  }
  const cookieOf = async (data: AccessSession): Promise<PanelSession> => {
    if (data.kind === 'owner') return { owner: true, via: data.profile?.name ?? 'oauth' }
    const person = /^\d+$/.test(data.memberId) ? await people.byId(Number(data.memberId)) : null
    if (!person) throw new Error('the panel signs in only its owner and the people on its list')
    return { person: person.id, role: person.role }
  }
  return {
    getSession: async (req) => access(await node.getSession(req)),
    createSession: async (res, data) => node.createSession(res, await cookieOf(data)),
    destroySession: (res) => node.destroySession(res),
    rotateSession: async (req, res) => access(await node.rotateSession(req, res)),
    createSessionWeb: async (headers, data) => web.createSession(headers, await cookieOf(data)),
    // The OAuth transaction cookie gets a key of its own, derived from the panel secret, so a value
    // sealed for one cookie can never be read as the other.
    getCookieSecret: () => createHash('sha256').update(`panel-oauth-tx:${secret}`).digest('hex'),
  }
}

/** Builds the sign-in for the providers `enabledProviders` offers. Callers check that list first. */
export function panelAuth(
  env: NodeJS.ProcessEnv = process.env,
  people: PeopleLookup = storedPeople,
) {
  const providers = enabledProviders(env)
  const owners = ownerAccounts(env)
  const access = defineAccess<PersonRole>({
    owners: {
      ...(owners.github.length > 0 ? { github: { ids: owners.github } } : {}),
      ...(owners.google.length > 0 ? { google: { emails: owners.google } } : {}),
    },
    roles: ['requester', 'pm'],
    // The owner is matched first, by the environment alone; only an account that is not the owner is looked up.
    members: {
      async memberOf(identity) {
        const account = accountOf(identity)
        const person = account ? await people.byAccount(identity.provider, account) : null
        return person ? String(person.id) : null
      },
      async roleIn(_scope, memberId) {
        return (await people.byId(Number(memberId)))?.role ?? null
      },
      scopesOf: async () => [],
    },
    onRefused: ({ provider, who, reason }) =>
      console.warn(`panel sign-in refused: ${provider} ${who} (${reason})`),
  })
  const built: AuthProvider<unknown>[] = providers.map((provider) => {
    const { clientId, clientSecret } = credentials(env, provider) as Credentials
    const redirectUri = callbackUrl(env, provider)
    return provider === 'github'
      ? (github({
          clientId,
          clientSecret,
          redirectUri,
          allowSignup: false,
        }) as AuthProvider<unknown>)
      : (google({
          clientId,
          clientSecret,
          redirectUri,
          prompt: 'select_account',
        }) as AuthProvider<unknown>)
  })
  const auth = Auth.create<AccessSession>({
    session: panelSessions(env.FACTORY_PANEL_SECRET as string, people),
    providers: built,
    onSignIn: access.onSignIn,
  })
  return { auth, providers }
}

export function isOAuthProvider(value: string): value is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly string[]).includes(value)
}

/** Starts a sign-in: a 302 to the provider with the transaction cookie set. */
export async function startSignIn(
  provider: OAuthProvider,
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  if (!enabledProviders(env).includes(provider))
    return Response.redirect(new URL(`/login?error=${provider}_not_configured`, request.url), 302)
  return panelAuth(env).auth.startSignInWeb(provider, request, { returnTo: '/' })
}

/** Ends a sign-in on a page: the panel with the session, or the login page with the error code. */
export async function finishSignIn(
  provider: OAuthProvider,
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  people: PeopleLookup = storedPeople,
): Promise<Response> {
  if (!enabledProviders(env).includes(provider))
    return Response.redirect(new URL(`/login?error=${provider}_not_configured`, request.url), 302)
  return signInCallback({ auth: panelAuth(env, people).auth, provider })(request)
}
