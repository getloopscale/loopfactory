import { createHash } from 'node:crypto'
import { defineAccess, signInCallback, type AccessSession } from 'loopzero-auth-access'
import { github } from 'loopzero-auth-github'
import { google } from 'loopzero-auth-google'
import { createSessionManager, createSessionManagerWeb } from 'loopzero/server/auth'
import { Auth, type AuthProvider, type SessionManager } from 'loopzero-sdk/server/auth'

import { COOKIE, MIN_SECRET, type PanelSession } from './session'

/** The providers the panel can sign its owner in with. */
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
 * The panel keeps one cookie whatever proved the owner: `{ owner: true }`, the same the token writes, so
 * `ownerFromNodeRequest` and every `ownerOnly` route need no change. A session that is not the owner is
 * never written; `defineAccess` refuses anyone else before this is reached, and this refuses again.
 */
export function panelSessions(secret: string): SessionManager<AccessSession> {
  const options = { secret, cookieName: COOKIE, maxAge: WEEK_SECONDS }
  const node = createSessionManager<PanelSession>(options)
  const web = createSessionManagerWeb<PanelSession>(options)
  const owner = (session: PanelSession | null): AccessSession | null =>
    session?.owner === true ? { kind: 'owner' } : null
  const onlyOwner = (data: AccessSession): PanelSession => {
    if (data.kind !== 'owner') throw new Error('the panel signs in only its owner')
    return { owner: true }
  }
  return {
    getSession: async (req) => owner(await node.getSession(req)),
    createSession: async (res, data) => node.createSession(res, onlyOwner(data)),
    destroySession: (res) => node.destroySession(res),
    rotateSession: async (req, res) => owner(await node.rotateSession(req, res)),
    createSessionWeb: async (headers, data) => web.createSession(headers, onlyOwner(data)),
    // The OAuth transaction cookie gets a key of its own, derived from the panel secret, so a value
    // sealed for one cookie can never be read as the other.
    getCookieSecret: () => createHash('sha256').update(`panel-oauth-tx:${secret}`).digest('hex'),
  }
}

/** Builds the sign-in for the providers `enabledProviders` offers. Callers check that list first. */
export function panelAuth(env: NodeJS.ProcessEnv = process.env) {
  const providers = enabledProviders(env)
  const owners = ownerAccounts(env)
  const access = defineAccess({
    owners: {
      ...(owners.github.length > 0 ? { github: { ids: owners.github } } : {}),
      ...(owners.google.length > 0 ? { google: { emails: owners.google } } : {}),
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
    session: panelSessions(env.FACTORY_PANEL_SECRET as string),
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
): Promise<Response> {
  if (!enabledProviders(env).includes(provider))
    return Response.redirect(new URL(`/login?error=${provider}_not_configured`, request.url), 302)
  return signInCallback({ auth: panelAuth(env).auth, provider })(request)
}
