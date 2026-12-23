// Registers the factory's GitHub App through GitHub's manifest flow: `pnpm github-app:setup`.
// Open the printed address in a browser signed in to GitHub, press "Create GitHub App", then install the App on
// the accounts whose repositories the factory may touch. The credentials are never printed: the private key goes
// to .secrets/<name>.pem and the variables to an env file (ENV_FILE, by default .env.<name>), both ignored by git.
// Moving those lines into .env.local is left to you, so a factory that already runs keeps the App it has.
//
//   APP_NAME     the App's name, unique on GitHub (default loopfactory-<six random hex digits>)
//   APP_OWNER    an organization that owns it; empty (the default) for the account signed in to GitHub
//   APP_URL      the page the App links to
//   WEBHOOK_URL  where GitHub delivers events; without it the webhook is created inactive
//   APP_PUBLIC   1 lets any account install it; by default only its owner can
//   PORT         the local port of the setup page (default 4567)
//   GITHUB_TOKEN a token to read the App's bot user with; without one GitHub limits the read by address
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ROUTED_EVENTS } from '../ingest/decide'
import {
  ACTIONS_PERMISSION,
  APP_PERMISSIONS,
  STATUSES_PERMISSION,
  WORKFLOWS_PERMISSION,
} from '../github/app'

export type SetupOptions = {
  name: string
  owner: string
  url: string
  webhookUrl?: string
  public: boolean
  port: number
}

/** The setup's options from the environment, refusing an App name GitHub would not take. */
export function setupOptions(env: NodeJS.ProcessEnv): SetupOptions {
  const name = env.APP_NAME || `loopfactory-${randomBytes(3).toString('hex')}`
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error(`APP_NAME "${name}" is not a slug: use lower-case letters, digits and hyphens`)
  }
  const port = Number(env.PORT ?? 4567)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`PORT "${env.PORT}" is not a port number`)
  }
  return {
    name,
    owner: env.APP_OWNER ?? '',
    url: env.APP_URL || 'https://github.com/getloopscale/loopfactory',
    ...(env.WEBHOOK_URL ? { webhookUrl: env.WEBHOOK_URL } : {}),
    public: env.APP_PUBLIC === '1',
    port,
  }
}

/** Where GitHub takes the manifest: the organization's settings, or those of the account signed in. */
export function settingsUrl(owner: string): string {
  return owner
    ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new`
    : 'https://github.com/settings/apps/new'
}

/** The App manifest: the events the factory routes and the permissions its tokens ask for. */
export function appManifest(options: SetupOptions) {
  return {
    name: options.name,
    url: options.url,
    description:
      'LoopFactory takes an issue labelled "factory", builds the change in an isolated sandbox, runs the checks of the repository, reviews the result and opens a pull request.',
    public: options.public,
    redirect_url: `http://localhost:${options.port}/redirect`,
    hook_attributes: options.webhookUrl
      ? { url: options.webhookUrl, active: true }
      : // Inactive until the factory has a public address; set it in the App's settings then.
        { url: 'https://example.com/api/webhooks/github', active: false },
    default_events: [...ROUTED_EVENTS],
    // The reads of a private repository also need the commit statuses.
    default_permissions: {
      metadata: 'read',
      ...APP_PERMISSIONS,
      ...WORKFLOWS_PERMISSION,
      ...ACTIONS_PERMISSION,
      ...STATUSES_PERMISSION,
    },
  }
}

/** What GitHub returns when it turns the manifest code into an App. */
export type CreatedApp = {
  id: number
  slug: string
  client_id: string
  pem: string
  webhook_secret: string | null
}

/** The variables the factory reads for its App, one per line. */
export function envFileContent(
  app: CreatedApp,
  botUserId: number | undefined,
  pemPath: string,
): string {
  return [
    `GITHUB_APP_ID=${app.id}`,
    `GITHUB_APP_BOT_USER_ID=${botUserId ?? ''}`,
    `GITHUB_APP_CLIENT_ID=${app.client_id}`,
    `GITHUB_APP_SLUG=${app.slug}`,
    `GITHUB_APP_PRIVATE_KEY_PATH=${pemPath}`,
    `GITHUB_WEBHOOK_SECRET=${app.webhook_secret ?? ''}`,
    '',
  ].join('\n')
}

const GITHUB_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

function page(res: ServerResponse, status: number, title: string, body: string) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
  res.end(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="font:16px system-ui;max-width:42rem;margin:3rem auto">${body}`,
  )
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type FinishedSetup = {
  app: CreatedApp
  pemPath: string
  envPath: string
  /** Why the bot user's id is missing from the env file, when GitHub did not give it. */
  botError?: string
}

/**
 * Turns the manifest code into the App and saves its credentials. GitHub shows the private key once, so the key
 * and the variables are written before anything else can fail (#1178). The bot user's id is asked for afterwards,
 * with `token` when there is one: without it GitHub rate-limits by address, and a refusal leaves the line empty.
 */
export async function finishSetup(
  code: string,
  options: { fetch: Fetch; dir: string; envFile: string; token?: string },
): Promise<FinishedSetup> {
  const response = await options.fetch(
    `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
    { method: 'POST', headers: GITHUB_HEADERS },
  )
  if (!response.ok) throw new Error(`GitHub answered ${response.status} to the manifest conversion`)
  const app = (await response.json()) as CreatedApp
  const secrets = join(options.dir, '.secrets')
  mkdirSync(secrets, { recursive: true, mode: 0o700 })
  const pemPath = `.secrets/${app.slug}.pem`
  writeFileSync(join(options.dir, pemPath), app.pem, { mode: 0o600 })
  chmodSync(join(options.dir, pemPath), 0o600)
  // resolve, not join: an absolute ENV_FILE (a scratch file outside the checkout) is taken as it is.
  const envPath = resolve(options.dir, options.envFile)
  const save = (botUserId: number | undefined) => {
    writeFileSync(envPath, envFileContent(app, botUserId, pemPath), { mode: 0o600 })
    chmodSync(envPath, 0o600)
  }
  save(undefined)
  // The App's commits carry the bot user's own email, which holds its id; GitHub adds a co-author to every
  // squash of a commit signed any other way.
  const bot = await options
    .fetch(`https://api.github.com/users/${encodeURIComponent(`${app.slug}[bot]`)}`, {
      headers: {
        ...GITHUB_HEADERS,
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
    })
    .catch((error: unknown) => error)
  if (!(bot instanceof Response) || !bot.ok) {
    const why = bot instanceof Response ? `GitHub answered ${bot.status}` : String(bot)
    return { app, pemPath, envPath, botError: `${why} for the user ${app.slug}[bot]` }
  }
  const { id } = (await bot.json()) as { id: number }
  save(id)
  return { app, pemPath, envPath }
}

/**
 * What the command prints once the App exists. The webhook secret is named on its own: it is not a `GITHUB_APP_*`
 * line, and a factory that leaves it behind refuses every delivery (#1217).
 */
export function nextSteps(
  { app, pemPath, botError }: Pick<FinishedSetup, 'app' | 'pemPath' | 'botError'>,
  envFile: string,
): { text: string; warn?: true }[] {
  const steps: { text: string; warn?: true }[] = [
    { text: `\nApp "${app.slug}" registered (id ${app.id}).` },
    {
      text: `Saved ${pemPath}, and the GITHUB_APP_* variables and GITHUB_WEBHOOK_SECRET in ${envFile}.`,
    },
  ]
  if (botError) {
    steps.push({
      warn: true,
      text: `GITHUB_APP_BOT_USER_ID is empty: ${botError}. Fill it with the output of: gh api "users/${app.slug}[bot]" -q .id`,
    })
  }
  if (!app.webhook_secret) {
    steps.push({
      warn: true,
      text: `GITHUB_WEBHOOK_SECRET is empty: GitHub gave the App no webhook secret. Set one in the App's settings and the same value in GITHUB_WEBHOOK_SECRET, or every delivery is refused.`,
    })
  }
  steps.push({
    text: `Next: install it where the factory works: https://github.com/apps/${app.slug}/installations/new`,
  })
  steps.push({
    text: `Then move every line of ${envFile}, GITHUB_WEBHOOK_SECRET included, into .env.local and restart the factory.`,
  })
  return steps
}

function run(options: SetupOptions, envFile: string, token: string | undefined) {
  const state = randomBytes(16).toString('hex')
  const manifest = JSON.stringify(appManifest(options))
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${options.port}`)
    if (url.pathname === '/') {
      page(
        res,
        200,
        `Register ${options.name}`,
        `<h1>Register the ${escapeHtml(options.name)} GitHub App</h1>
<p>This sends the manifest to GitHub, which asks you to confirm the name and press <b>Create GitHub App</b>.</p>
<form action="${settingsUrl(options.owner)}?state=${state}" method="post">
<input type="hidden" name="manifest" value="${escapeHtml(manifest)}">
<button type="submit" style="font-size:1rem;padding:.6rem 1rem">Continue to GitHub</button></form>`,
      )
      return
    }
    if (url.pathname !== '/redirect') {
      res.writeHead(404).end()
      return
    }
    const code = url.searchParams.get('code')
    if (url.searchParams.get('state') !== state || !code) {
      res.writeHead(400).end('state mismatch or no code')
      return
    }
    finishSetup(code, { fetch, dir: process.cwd(), envFile, token })
      .then((finished) => {
        const { app } = finished
        const install = `https://github.com/apps/${app.slug}/installations/new`
        for (const step of nextSteps(finished, envFile)) {
          if (step.warn) console.error(step.text)
          else console.log(step.text)
        }
        page(
          res,
          200,
          'Done',
          `<h1>Done</h1><p>The App <b>${escapeHtml(app.slug)}</b> exists and its credentials were saved on this machine.</p>
<p>Now <a href="${install}">install it</a> on the accounts whose repositories the factory works on. You can close this tab.</p>`,
        )
        setTimeout(() => server.close(), 500)
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`setup failed: ${message}`)
        page(res, 502, 'Setup failed', `<h1>Setup failed</h1><p>${escapeHtml(message)}</p>`)
        process.exitCode = 1
        setTimeout(() => server.close(), 500)
      })
  })
  server.listen(options.port, '127.0.0.1', () => {
    console.log(
      `Open http://localhost:${options.port} in a browser signed in to GitHub as ${options.owner ? `an owner of ${options.owner}` : 'the account that will own the App'}.`,
    )
  })
}

const isEntryPoint = (url: string, argv1: string | undefined) =>
  argv1 !== undefined && fileURLToPath(url) === realpathSync(argv1)

if (isEntryPoint(import.meta.url, process.argv[1])) {
  const options = setupOptions(process.env)
  run(
    options,
    process.env.ENV_FILE || `.env.${options.name}`,
    process.env.GITHUB_TOKEN || undefined,
  )
}
