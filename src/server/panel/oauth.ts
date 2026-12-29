import { createHash } from 'node:crypto'
import { AccessRefusedError, signInCallback, type SignInIdentity } from 'loopzero-auth-access'
import { github } from 'loopzero-auth-github'
import { google } from 'loopzero-auth-google'
import { createSessionManager, createSessionManagerWeb } from 'loopzero/server/auth'
import { Auth, type AuthProvider, type SessionManager } from 'loopzero-sdk/server/auth'

import type { PersonRole } from '../../shared/panel'

import { COOKIE, MIN_SECRET, namesAccount, type PanelSession } from './session'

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
 * The providers the panel offers: each needs its client credentials, the panel's address and the panel's session
 * secret. An owner account of the provider's kind is not needed, since a person on the owner's list may sign in
 * with it (#1192); who gets in is decided only by `decideSignIn`, so an account on no list is refused all the same.
 */
export function enabledProviders(env: NodeJS.ProcessEnv = process.env): OAuthProvider[] {
  const secret = env.FACTORY_PANEL_SECRET
  if (!secret || secret.length < MIN_SECRET || !panelUrl(env)) return []
  ownerAccounts(env) // a typo in the owner list still throws here, before any button is offered
  return OAUTH_PROVIDERS.filter((provider) => credentials(env, provider))
}

export function callbackUrl(env: NodeJS.ProcessEnv, provider: OAuthProvider): string {
  const base = panelUrl(env)
  if (!base) throw new Error('FACTORY_PANEL_URL is not set')
  return new URL(`/api/panel/auth/${provider}/callback`, base).href
}

/**
 * Who a sign-in let in. The owner carries the account that proved it (`github:<numeric id>` or
 * `google:<verified address>`), never a display name, which its holder can change; a person carries the id of
 * their row on the list and the role it holds now.
 */
export type SignInSession =
  { kind: 'owner'; via: string } | { kind: 'member'; person: number; role: PersonRole }

/** The identity in a provider's profile, read the way `loopzero-auth-access` reads it. */
export function identityOf(provider: string, profile: unknown): SignInIdentity | null {
  if (typeof profile !== 'object' || profile === null) return null
  const f = profile as Record<string, unknown>
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)
  if (provider === 'github') {
    const id = f.id
    const login = text(f.login)
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || !login) return null
    return { provider, id, login }
  }
  if (provider === 'google') {
    const sub = text(f.sub)
    const email = text(f.email)
    if (!sub || !email) return null
    return { provider, sub, email, emailVerified: f.email_verified === true }
  }
  return null
}

/**
 * Who may sign in: an owner account the environment names first, then a person on the list, else a refusal
 * `signInCallback` turns into `/login?error=<provider>_<code>` with no session. The environment alone makes an
 * owner, so nothing on the list can create one; a Google address counts only when Google verified it.
 */
export function decideSignIn(env: NodeJS.ProcessEnv, people: PeopleLookup) {
  const owners = ownerAccounts(env)
  const refuse = (provider: string, who: string, code: 'not_allowed' | 'email_not_verified') => {
    console.warn(`panel sign-in refused: ${provider} ${who} (${code})`)
    return new AccessRefusedError(code, provider)
  }
  return async ({ provider, profile }: { provider: string; profile: unknown }) => {
    const identity = identityOf(provider, profile)
    if (!identity) throw refuse(provider, `${provider}:unreadable-profile`, 'not_allowed')
    if (identity.provider === 'google' && !identity.emailVerified)
      throw refuse(provider, 'google:unverified', 'email_not_verified')
    const account = accountOf(identity) as string
    const owner =
      identity.provider === 'github'
        ? owners.github.includes(identity.id)
        : owners.google.includes(account)
    if (owner) return { kind: 'owner', via: `${identity.provider}:${account}` } as SignInSession
    const person = await people.byAccount(identity.provider, account)
    if (person) return { kind: 'member', person: person.id, role: person.role } as SignInSession
    throw refuse(
      provider,
      identity.provider === 'github' ? `github:${identity.id}` : 'google:(address withheld)',
      'not_allowed',
    )
  }
}

/**
 * The panel keeps one cookie whatever proved who: `{ owner: true, via }` with the account in `via`, so
 * `ownerFromNodeRequest` and every `ownerOnly` route need no change, or `{ person, role }` for a person on the
 * owner's list (#1192). A member session is written only for a person the list still holds, with the role it
 * holds now.
 */
export function panelSessions(
  secret: string,
  people: PeopleLookup = storedPeople,
): SessionManager<SignInSession> {
  const options = { secret, cookieName: COOKIE, maxAge: WEEK_SECONDS }
  const node = createSessionManager<PanelSession>(options)
  const web = createSessionManagerWeb<PanelSession>(options)
  const signedIn = (session: PanelSession | null): SignInSession | null => {
    if (!session) return null
    if ('owner' in session)
      // An owner's cookie that names no account (the retired token login's, #1756) is nobody.
      return session.owner === true && namesAccount(session.via)
        ? { kind: 'owner', via: session.via }
        : null
    return Number.isInteger(session.person)
      ? { kind: 'member', person: session.person, role: session.role }
      : null
  }
  const cookieOf = async (data: SignInSession): Promise<PanelSession> => {
    if (data.kind === 'owner') return { owner: true, via: data.via }
    const person = await people.byId(data.person)
    if (!person) throw new Error('the panel signs in only its owner and the people on its list')
    return { person: person.id, role: person.role }
  }
  return {
    getSession: async (req) => signedIn(await node.getSession(req)),
    createSession: async (res, data) => node.createSession(res, await cookieOf(data)),
    destroySession: (res) => node.destroySession(res),
    rotateSession: async (req, res) => signedIn(await node.rotateSession(req, res)),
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
  const auth = Auth.create<SignInSession>({
    session: panelSessions(env.FACTORY_PANEL_SECRET as string, people),
    providers: built,
    onSignIn: decideSignIn(env, people),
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
