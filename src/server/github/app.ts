import { createSign } from 'node:crypto'

import { z } from 'zod'

import { gated } from './rate-limit'
import { retryRead } from './retry-read'

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export type InstallationToken = {
  token: string
  expiresAt: Date
  /**
   * Whether the token carries `actions: write`, which rerunning a workflow needs. Only an installation that
   * granted it gets one; a token without this field is taken as not having it.
   */
  actionsWrite?: boolean
}

/** One try by GitHub to deliver a webhook to us, as the App's delivery log lists it. */
export type HookDelivery = {
  /** A string: GitHub's delivery ids are 64-bit, and a JavaScript number cannot hold them exactly. */
  id: string
  /** The `X-GitHub-Delivery` header: the same for every redelivery of one event. */
  guid: string
  deliveredAt: Date
  statusCode: number
  event: string
}

/** What the App can do with its own key, with no repository involved. */
export type AppHooks = {
  /**
   * The App's recent webhook deliveries, newest first. With `since`, it pages until a delivery older
   * than it (or the last page), up to `DELIVERY_PAGE_CEILING` pages unless `pages` says otherwise.
   */
  hookDeliveries(options?: { pages?: number; since?: Date }): Promise<HookDelivery[]>
  /** Asks GitHub to send a delivery again. */
  redeliver(deliveryId: string): Promise<void>
}

/** A repository the App can reach, which is not the same as one the factory may work in. */
export type ReachableRepository = { fullName: string; private: boolean; defaultBranch: string }

/** Where the App is installed: one account, and the GitHub page where its repositories are chosen. */
export type AppInstallation = {
  id: number
  account: string
  type: 'User' | 'Organization'
  selection: 'all' | 'selected'
  /** The account's page for this installation, where the owner changes which repositories it reaches. */
  url: string
}

/** The one place a token is not limited to a repository: it can only read the list of them. */
export type AppRepos = {
  /** Repositories the installations cover. */
  installationRepositories(): Promise<ReachableRepository[]>
  /** The accounts the App is installed on. */
  installations(): Promise<AppInstallation[]>
  /** The account that owns the App. A private App can only be installed by it. */
  owner(): Promise<string>
}

/** What the App is subscribed to, which its owner changes on GitHub and nowhere else. */
export type AppEvents = {
  /** The webhook events GitHub sends the App, and the page where its owner chooses them. */
  subscriptions(): Promise<{ events: string[]; settingsUrl: string; owner?: string }>
}

/** What an installation was granted, which its account accepts on GitHub and nowhere else. */
export type AppAccess = {
  /**
   * The permissions of the installation that covers a repository, by name (`contents: 'write'`), or
   * undefined when the App is not installed on it.
   */
  installationPermissions(repo: string): Promise<Record<string, string> | undefined>
}

export type GithubApp = {
  /**
   * A short-lived token limited to one repository. There is no way to ask for a token without a
   * repository: the app is installed on every repository of the account, so the limit lives here.
   */
  installationToken(repo: string, options?: TokenOptions): Promise<InstallationToken>
}

/** What a token is asked for beyond `APP_PERMISSIONS`. */
export type TokenOptions = {
  /**
   * `workflows: write` as well: only for a push whose commits touch `.github/workflows`, since GitHub refuses one
   * from a token without it. Every other token goes without, so a credential the sandbox's git holds cannot
   * change a workflow.
   */
  workflows?: boolean
  /**
   * A read-only token (`contents: read` and nothing else) for these repositories of the same owner instead of
   * `repo` itself: the private Go modules a run downloads during its clone (getloopscale/loopfactory#1605).
   * GitHub refuses the mint when the App cannot read one of them.
   */
  read?: string[]
}

export type GithubAppOptions = {
  appId: string
  /** PEM of the app's private key. */
  privateKey: string
  fetch?: FetchLike
  apiUrl?: string
  now?: () => number
  /** The pause before a read that GitHub answered with a 5xx is asked again. */
  wait?: (ms: number) => Promise<void>
  /** Where a structured log line goes (the delivery ceiling). */
  log?: (line: string) => void
}

/** Pages of the delivery log read at most when paging back to a time, 100 deliveries each. */
export const DELIVERY_PAGE_CEILING = 100
/** Pages read when no time is given. */
const DEFAULT_DELIVERY_PAGES = 3

/** What every token the factory mints carries. */
export const APP_PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  checks: 'write',
} as const

/** What a read token carries (`TokenOptions.read`): the contents of the repositories it names, nothing else. */
export const READ_PERMISSIONS = { contents: 'read' } as const

/**
 * GitHub refuses a push that touches `.github/workflows` from a token without it, and a fix to a repository's
 * CI is often exactly that. Every installation must have accepted it, but a token carries it only when it is
 * asked for (`TokenOptions.workflows`).
 */
export const WORKFLOWS_PERMISSION = { workflows: 'write' } as const

/** The permission a rerun of failed jobs needs, asked only of an installation that granted it. */
export const ACTIONS_PERMISSION = { actions: 'write' } as const

/**
 * The read of a commit's statuses (the repository doctor's recent checks, the combined status of a head). Asked
 * only of an installation that granted it, read or write, so one that has not accepted it still mints its token;
 * the doctor names it as missing.
 */
export const STATUSES_PERMISSION = { statuses: 'read' } as const

/** How long the list of reachable repositories is kept. */
const LIST_TTL_MS = 15_000

/**
 * A token with less than this left is replaced rather than handed out, so one handed out is at most five
 * minutes old. A run renews its token every `CREDENTIAL_RENEWAL_MS` (factory/credential-renewal.ts), and
 * drain.test.ts keeps the token a run holds at least half an hour from expiring. GitHub's last an hour.
 */
export const TOKEN_LIFE_LEFT_MS = 55 * 60_000

/** The part of `GET /app` that says what the App hears and whose settings page changes it. */
const appDescription = z.object({
  slug: z.string(),
  owner: z.object({ login: z.string(), type: z.string().optional() }),
  events: z.array(z.string()),
})

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const base64url = (value: unknown) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')

export function createGithubApp(
  options: GithubAppOptions,
): GithubApp & AppHooks & AppRepos & AppEvents & AppAccess {
  const { appId, privateKey, apiUrl = 'https://api.github.com' } = options
  // Every call goes through the rate gate: counted, its budget recorded, a refusal for the limit typed.
  const fetchImpl: FetchLike = gated(options.fetch ?? ((url, init) => fetch(url, init)))
  const now = options.now ?? Date.now
  const wait = options.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const log = options.log ?? ((line: string) => console.log(line))
  const cache = new Map<string, InstallationToken>()
  let listed: { at: number; repositories: ReachableRepository[] } | undefined
  let installed: { at: number; installations: AppInstallation[] } | undefined

  function appJwt(): string {
    const seconds = Math.floor(now() / 1000)
    const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({
      iat: seconds - 60,
      exp: seconds + 540,
      iss: appId,
    })}`
    const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url')
    return `${unsigned}.${signature}`
  }

  async function call(path: string, init: RequestInit = {}): Promise<Response> {
    const isRead = (init.method ?? 'GET') === 'GET'
    // A read GitHub answers with a 5xx, or the network drops, is asked again with a pause; a call that changes something never is.
    return retryRead(
      () =>
        fetchImpl(`${apiUrl}${path}`, {
          ...init,
          headers: {
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            authorization: `Bearer ${appJwt()}`,
            ...(init.body ? { 'content-type': 'application/json' } : {}),
          },
        }),
      wait,
      isRead,
    )
  }

  async function listInstallations(): Promise<AppInstallation[]> {
    if (installed && now() - installed.at < LIST_TTL_MS) return installed.installations
    const response = await call('/app/installations')
    if (!response.ok) throw new Error(`GitHub answered ${response.status} listing installations`)
    const rows = (await response.json()) as {
      id: number
      account: { login: string; type: string }
      repository_selection: string
      html_url: string
    }[]
    const installations = rows.map((r): AppInstallation => ({
      id: r.id,
      account: r.account.login,
      type: r.account.type === 'Organization' ? 'Organization' : 'User',
      selection: r.repository_selection === 'all' ? 'all' : 'selected',
      url: r.html_url,
    }))
    installed = { at: now(), installations }
    return installations
  }

  return {
    installations: listInstallations,
    async owner() {
      const response = await call('/app')
      if (!response.ok) throw new Error(`GitHub answered ${response.status} reading the App`)
      return ((await response.json()) as { owner: { login: string } }).owner.login
    },
    async subscriptions() {
      const response = await call('/app')
      if (!response.ok) throw new Error(`GitHub answered ${response.status} reading the App`)
      const described = appDescription.safeParse(await response.json())
      if (!described.success) {
        throw new Error(
          `GitHub described the App without its slug, owner or events: ${z.prettifyError(described.error)}`,
        )
      }
      const { slug, owner, events } = described.data
      // An App's settings live under its owner: the account's own, or the organization's.
      const account =
        owner.type === 'Organization' ? `organizations/${owner.login}/settings` : 'settings'
      return {
        events,
        settingsUrl: `https://github.com/${account}/apps/${slug}/permissions`,
        owner: owner.login,
      }
    },
    async installationPermissions(repo) {
      if (!REPO.test(repo)) {
        throw new Error(`repository must be written owner/name, got ${JSON.stringify(repo)}`)
      }
      const response = await call(`/repos/${repo}/installation`)
      if (response.status === 404) return undefined
      if (!response.ok) {
        throw new Error(`GitHub answered ${response.status} reading the installation of ${repo}`)
      }
      return ((await response.json()) as { permissions?: Record<string, string> }).permissions ?? {}
    },
    async installationRepositories() {
      // The list is walked page by page, so a page that asks twice in a row is answered from memory.
      if (listed && now() - listed.at < LIST_TTL_MS) return listed.repositories
      const installations = await listInstallations()
      const found: ReachableRepository[] = []
      for (const { id } of installations) {
        // Reading names and visibility needs metadata and nothing else, and this token never writes.
        const minted = await call(`/app/installations/${id}/access_tokens`, {
          method: 'POST',
          body: JSON.stringify({ permissions: { metadata: 'read' } }),
        })
        if (minted.status !== 201) {
          throw new Error(`GitHub answered ${minted.status} minting a listing token`)
        }
        const { token } = (await minted.json()) as { token: string }
        for (let page = 1; page <= 10; page++) {
          const response = await fetchImpl(
            `${apiUrl}/installation/repositories?per_page=100&page=${page}`,
            {
              headers: {
                accept: 'application/vnd.github+json',
                'x-github-api-version': '2022-11-28',
                authorization: `Bearer ${token}`,
              },
            },
          )
          if (!response.ok)
            throw new Error(`GitHub answered ${response.status} listing repositories`)
          const body = (await response.json()) as {
            repositories: { full_name: string; private: boolean; default_branch: string }[]
          }
          for (const r of body.repositories) {
            found.push({
              fullName: r.full_name,
              private: r.private,
              defaultBranch: r.default_branch,
            })
          }
          if (body.repositories.length < 100) break
        }
      }
      const repositories = found.sort((a, b) => a.fullName.localeCompare(b.fullName))
      listed = { at: now(), repositories }
      return repositories
    },
    async hookDeliveries({ pages, since } = {}) {
      const limit = pages ?? (since ? DELIVERY_PAGE_CEILING : DEFAULT_DELIVERY_PAGES)
      const found: HookDelivery[] = []
      let path: string | undefined = '/app/hook/deliveries?per_page=100'
      let reachedSince = false
      let read = 0
      for (; path && !reachedSince && read < limit; read++) {
        const response = await call(path)
        if (!response.ok) throw new Error(`GitHub answered ${response.status} listing deliveries`)
        // The ids go through as text before parsing: past 2^53 a number is rounded, and the rounded id
        // is one GitHub has never heard of.
        const text = (await response.text()).replace(/"id"\s*:\s*(\d+)/g, '"id":"$1"')
        const rows = JSON.parse(text) as {
          id: string
          guid: string
          delivered_at: string
          status_code: number
          event: string
        }[]
        for (const r of rows) {
          const deliveredAt = new Date(r.delivered_at)
          if (since && deliveredAt.getTime() < since.getTime()) reachedSince = true
          found.push({
            id: r.id,
            guid: r.guid,
            deliveredAt,
            statusCode: r.status_code,
            event: r.event,
          })
        }
        const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')
        path = next ? next[1].replace(apiUrl, '') : undefined
      }
      if (since && path && !reachedSince) {
        log(
          JSON.stringify({
            event: 'hook_deliveries_ceiling',
            pages: read,
            deliveries: found.length,
            since: since.toISOString(),
          }),
        )
      }
      return found
    },
    async redeliver(deliveryId) {
      if (!/^\d+$/.test(deliveryId)) throw new Error(`not a delivery id: ${deliveryId}`)
      const response = await call(`/app/hook/deliveries/${deliveryId}/attempts`, { method: 'POST' })
      if (response.status !== 202) {
        throw new Error(`GitHub answered ${response.status} redelivering ${deliveryId}`)
      }
    },
    async installationToken(repo, options = {}) {
      if (!REPO.test(repo)) {
        throw new Error(`repository must be written owner/name, got ${JSON.stringify(repo)}`)
      }
      const read = options.read ? [...new Set(options.read)].sort() : undefined
      if (read && (!read.length || read.some((name) => !REPO.test(`o/${name}`)))) {
        throw new Error(`repositories to read must be names, got ${JSON.stringify(options.read)}`)
      }
      const workflows = options.workflows === true && !read
      // A token with workflows is never handed out for one asked without, nor the other way round, and a read
      // token never for either.
      const key = read ? `${repo}#read:${read.join(',')}` : workflows ? `${repo}#workflows` : repo
      const cached = cache.get(key)
      if (cached && cached.expiresAt.getTime() - now() > TOKEN_LIFE_LEFT_MS) return cached

      const name = repo.split('/')[1]
      const installation = await call(`/repos/${repo}/installation`)
      if (installation.status === 404) {
        throw new Error(`the GitHub App is not installed on ${repo}`)
      }
      if (!installation.ok) {
        throw new Error(
          `GitHub answered ${installation.status} looking up the installation of ${repo}`,
        )
      }
      const { id, permissions } = (await installation.json()) as {
        id: number
        permissions?: Record<string, string>
      }
      // Never asked unconditionally: an installation that has not accepted it would fail every mint.
      const actionsWrite = permissions?.actions === 'write'
      const statusesRead = permissions?.statuses === 'read' || permissions?.statuses === 'write'

      const minted = await call(`/app/installations/${id}/access_tokens`, {
        method: 'POST',
        body: JSON.stringify(
          read
            ? { repositories: read, permissions: READ_PERMISSIONS }
            : {
                repositories: [name],
                permissions: {
                  ...APP_PERMISSIONS,
                  ...(workflows ? WORKFLOWS_PERMISSION : {}),
                  ...(actionsWrite ? ACTIONS_PERMISSION : {}),
                  ...(statusesRead ? STATUSES_PERMISSION : {}),
                },
              },
        ),
      })
      if (minted.status !== 201) {
        throw new Error(
          read
            ? `GitHub answered ${minted.status} minting a read token for ${read.map((r) => `${repo.split('/')[0]}/${r}`).join(', ')}`
            : `GitHub answered ${minted.status} minting a token for ${repo}`,
        )
      }
      const body = (await minted.json()) as { token: string; expires_at: string }
      const token: InstallationToken = {
        token: body.token,
        expiresAt: new Date(body.expires_at),
        actionsWrite: actionsWrite && !read,
      }
      cache.set(key, token)
      return token
    },
  }
}
