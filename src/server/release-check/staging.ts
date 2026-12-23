import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { domainToASCII } from 'node:url'
import { parseEnv } from 'node:util'

import { z } from 'zod'

import type { SetupReport } from '../../shared/panel'

import { readDatabaseUrl } from '../db/config'
import { stagingCookie, type StagingAccess } from './session'

/**
 * Before a round's first agent, staging is moved to the round's release and must serve the commit of its tag
 * (#1143). A staging that serves another build, or will not say which, makes every finding describe code the
 * round is not about, so the round ends `incomplete` with the reason instead.
 */

/** Compare the database names decoded by storageFromUrl, irrespective of credentials. */
export function databaseIdentity(url: string) {
  const db = new URL(readDatabaseUrl({ DATABASE_URL: url }))
  const name = decodeURIComponent(db.pathname.slice(1))
  // postgres: URLs leave numeric host spellings intact. The WHATWG host
  // parser canonicalizes abbreviated, octal, hexadecimal and integer IPv4.
  const host = domainToASCII(db.hostname)
    .replace(/\.$/, '')
    .replace(/^(localhost|\[::1\])$/, '127.0.0.1')
  if (
    !host ||
    host === '0.0.0.0' ||
    host === '[::]' ||
    db.port === '0' ||
    host.startsWith('[::ffff:') ||
    !name ||
    ['host', 'hostaddr', 'port', 'database', 'dbname'].some((k) => db.searchParams.has(k))
  )
    throw new StagingDeployError('ambiguous staging database address')
  return JSON.stringify([host, db.port || '5432', name])
}

/** Each staging service can pin its database in production configuration. A
 * pin is checked against the checkout before that service can migrate anything.
 * Without a pin we need the peer's configuration to establish isolation. */
export function checkStagingDatabases(
  env: NodeJS.ProcessEnv,
  gate: boolean,
  identity: string,
  peerDir?: string,
) {
  const gateDatabase = env.FACTORY_GATE_DATABASE?.trim()
  const roundDatabase = env.FACTORY_RELEASE_CHECK_STAGING_DATABASE?.trim()
  const own = gate ? gateDatabase : roundDatabase
  const peer = gate ? roundDatabase : gateDatabase
  if (own && databaseIdentity(own) !== identity)
    throw new StagingDeployError('the staging database differs from its configured identity')
  if (peer && databaseIdentity(peer) === identity)
    throw new StagingDeployError('gate and long round share a database')
  if (!peerDir) return
  let peerIdentity: string
  try {
    const config = readFileSync(join(peerDir, '.env.local'), 'utf8')
    peerIdentity = databaseIdentity(readDatabaseUrl(parseEnv(config)))
  } catch (error) {
    if (peer) return
    throw error
  }
  if (identity === peerIdentity)
    throw new StagingDeployError('gate and long round share a database')
}

/** How long staging has to answer with the tag's commit after a deploy restarted it. */
export const HEALTH_WAIT_MS = 120_000
/** One read of `/api/health`. */
export const HEALTH_READ_MS = 5_000
/** A deploy installs and builds a release: long, but not unbounded. */
export const DEPLOY_LIMIT_MS = 30 * 60_000

export type Served = { commit: string | null } | { error: string }

export type PreflightDeps = {
  /** Moves staging to the tag; nothing when no staging checkout is configured. Throws with why it failed. */
  deploy?: (tag: string) => Promise<void>
  /** What staging's `/api/health` says it serves. */
  served: () => Promise<Served>
  /** Staging's own Setup report, read once it serves the tag's commit; nothing skips the check. */
  setup?: () => Promise<SetupRead>
  /** Staging's Repositories list, read once Setup has every prerequisite; nothing skips the check. */
  repositories?: () => Promise<RepositoriesRead>
  /** The test repositories the agents are told to stay on; empty means any repository staging reaches. */
  testRepositories?: string[]
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
}

const short = (sha: string) => sha.slice(0, 12)

/** Why staging does not serve `sha`, or nothing when it does. An unknown commit is never a match. */
export function servedReason(served: Served, round: { tag: string; sha: string }) {
  if ('error' in served) return `staging did not say which commit it serves: ${served.error}`
  if (served.commit === round.sha) return undefined
  const what = served.commit
    ? `commit ${short(served.commit)}`
    : 'a build that does not name its commit'
  return `staging serves ${what}, not ${round.tag} (${short(round.sha)})`
}

/** Deploys the tag when staging can be deployed, then waits for it to serve the tag's commit. */
export async function stagingPreflight(
  deps: PreflightDeps,
  round: { tag: string; sha: string },
): Promise<string | undefined> {
  if (deps.deploy) {
    try {
      await deps.deploy(round.tag)
    } catch (error) {
      return `staging could not be deployed to ${round.tag}: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = now() + (deps.deploy ? (deps.waitMs ?? HEALTH_WAIT_MS) : 0)
  for (;;) {
    const reason = servedReason(await deps.served(), round)
    if (reason && now() < deadline) {
      await sleep(2_000)
      continue
    }
    if (reason) return reason
    if (deps.setup) {
      const missing = setupReason(await deps.setup())
      if (missing) return missing
    }
    if (!deps.repositories) return undefined
    return repositoriesReason(await deps.repositories(), deps.testRepositories ?? [])
  }
}

/**
 * A journey opens an issue on a test repository, so staging must list one its GitHub App reaches (#1216). Setup can
 * say the App is there while it is installed on none of them; the Repositories page is what the agent reads.
 */
export type RepositoriesRead =
  { repositories: { fullName: string; reachable: boolean }[] } | { error: string }

const REPOSITORIES_VIEW = z.object({
  repositories: z.array(z.object({ fullName: z.string(), reachable: z.boolean() })),
  error: z.string().nullable().optional(),
  notConfigured: z.string().optional(),
})

/** Why no journey could open an issue on staging, or nothing when a test repository is listed and reachable. */
export function repositoriesReason(
  read: RepositoriesRead,
  testRepositories: string[],
): string | undefined {
  if ('error' in read) return `staging's repositories could not be read: ${read.error}`
  const reachable = read.repositories.filter((r) => r.reachable).map((r) => r.fullName)
  const wanted = testRepositories.map((name) => name.toLowerCase())
  const usable = wanted.length
    ? reachable.filter((name) => wanted.includes(name.toLowerCase()))
    : reachable
  if (usable.length > 0) return undefined
  if (wanted.length === 0) return 'staging lists no repository its GitHub App reaches'
  return `staging lists none of the test repositories its GitHub App reaches: ${testRepositories.join(', ')}`
}

/**
 * Reads staging's Repositories list as its owner, bounded in time. A list the panel says it could not build (no App,
 * or GitHub not answering) is an error with that reason, never an empty list.
 */
export async function readRepositories(
  access: StagingAccess,
  fetcher: typeof fetch = fetch,
  limitMs = SETUP_READ_MS,
): Promise<RepositoriesRead> {
  let cookie: string
  try {
    cookie = await stagingCookie(access, fetcher)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  try {
    const response = await fetcher(new URL('/api/panel/repositories', access.url), {
      headers: { cookie },
      signal: AbortSignal.timeout(limitMs),
    })
    if (!response.ok) return { error: `/api/panel/repositories answered ${response.status}` }
    const parsed = REPOSITORIES_VIEW.safeParse(await response.json().catch(() => undefined))
    if (!parsed.success)
      return { error: '/api/panel/repositories answered something that is not a list' }
    if (parsed.data.notConfigured)
      return { error: 'the GitHub App is not connected, so no repository is listed' }
    if (parsed.data.error) return { error: `GitHub could not be asked: ${parsed.data.error}` }
    return { repositories: parsed.data.repositories }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * What a journey needs of staging before an agent can use it (#1202): a GitHub App that lists the test
 * repositories, a webhook secret so a labelled issue becomes a task, and a sandbox for the agents. Staging's own
 * Setup page says whether each is there; a round on a staging without them finds only the missing configuration.
 */
export const PREREQUISITES = ['github', 'secret', 'sandbox'] as const

export type SetupRead = { report: SetupReport } | { error: string }

const SETUP_ITEM = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(['ok', 'warn', 'missing']),
  detail: z.string(),
})
const SETUP_REPORT = z.object({ ready: z.boolean(), items: z.array(SETUP_ITEM) })

/** Why staging's Setup keeps a journey from starting, or nothing when every prerequisite is there. */
export function setupReason(read: SetupRead): string | undefined {
  if ('error' in read) return `staging's Setup could not be read: ${read.error}`
  const missing = PREREQUISITES.flatMap((id) => {
    const found = read.report.items.filter((i) => i.id === id)
    if (found.length > 1) return [`${id}: reported ${found.length} times, so it cannot be told`]
    const item = found.at(0)
    if (!item) return [`${id}: not in the report`]
    return item.status === 'missing' ? [`${item.label}: ${item.detail}`] : []
  })
  if (missing.length === 0) return undefined
  return `staging is not set up for a journey: ${missing.join(' ')}`
}

/** One sign-in and one read of `/api/panel/setup`; Setup probes GitHub and the sandbox, so it gets longer. */
export const SETUP_READ_MS = 30_000

/**
 * Reads staging's Setup report as its owner, bounded in time. An error names what the panel answered, never
 * the token or the cookie.
 */
export async function readSetup(
  access: StagingAccess,
  fetcher: typeof fetch = fetch,
  limitMs = SETUP_READ_MS,
): Promise<SetupRead> {
  let cookie: string
  try {
    cookie = await stagingCookie(access, fetcher)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  try {
    const response = await fetcher(new URL('/api/panel/setup', access.url), {
      headers: { cookie },
      signal: AbortSignal.timeout(limitMs),
    })
    if (!response.ok) return { error: `/api/panel/setup answered ${response.status}` }
    const parsed = SETUP_REPORT.safeParse(await response.json().catch(() => undefined))
    if (!parsed.success)
      return { error: '/api/panel/setup answered something that is not a report' }
    return { report: parsed.data }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Reads `/api/health` of staging, bounded in time. */
export async function readServed(
  url: string,
  fetcher: typeof fetch = fetch,
  limitMs = HEALTH_READ_MS,
  signal?: AbortSignal,
): Promise<Served> {
  try {
    const response = await fetcher(new URL('/api/health', url), {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(limitMs)])
        : AbortSignal.timeout(limitMs),
    })
    if (!response.ok) return { error: `/api/health answered ${response.status}` }
    const body = (await response.json()) as { commit?: unknown; status?: unknown }
    if (body.status !== 'ok') return { error: '/api/health did not report ok' }
    return { commit: typeof body.commit === 'string' ? body.commit : null }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** The last lines a failed command printed, enough to say why without the whole build log. */
const tail = (text: string, lines = 5) => text.trim().split('\n').slice(-lines).join('\n')

/** Runs one command of a deploy; rejects with what it printed last when it fails. */
export type DeployCommand = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<string>

const runCommand: DeployCommand = (command, args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, env, timeout: DEPLOY_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        reject(new Error(tail(String(stderr)) || error.message))
      },
    )
  })

/** A gate can expire inside an install or build. Cancel the whole command group, including pnpm children. */
export function gateCommand(signal: AbortSignal): DeployCommand {
  return (command, args, options) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const child = spawn(command, args, {
        ...options,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      let output = ''
      child.stdout.on('data', (chunk) => {
        output = (output + chunk).slice(-4096)
      })
      const cancel = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            /* already stopped */
          }
        }
      }
      signal.addEventListener('abort', cancel, { once: true })
      child.once('error', reject)
      child.once('close', (code) => {
        signal.removeEventListener('abort', cancel)
        if (code === 0) resolve(output)
        else reject(new Error(`${command} exited ${code}`))
      })
    })
}

/** Thrown when staging was not deployed; the message says why and what was left changed. */
export class StagingDeployError extends Error {
  constructor(reason: string) {
    super(`staging was not deployed: ${reason}`)
    this.name = 'StagingDeployError'
  }
}

export class StagingTagError extends StagingDeployError {}

const PRODUCTION_UNITS = /^(aifactory(\.service)?|aifactory-worker@.*|aifactory-feeder.*)$/

/**
 * Moves staging to one release (#1143): fetches the tag into the staging checkout, checks it out, installs, builds
 * (which records the commit `/api/health` reports), migrates the staging database and restarts the staging service.
 * Production is never touched: the checkout, the service and the database are staging's own, named by the
 * environment, and a deploy that cannot tell them apart from production's changes nothing.
 *
 *   FACTORY_RELEASE_CHECK_STAGING_DIR      the staging checkout (not this one)
 *   FACTORY_RELEASE_CHECK_STAGING_SERVICE  its systemd user unit, restarted after the build
 *   FACTORY_RELEASE_CHECK_STAGING_REMOTE   where the tag is fetched from (a remote name or a URL; default origin)
 *
 * The staging database is the DATABASE_URL of the staging checkout's own .env.local, never the caller's.
 */
export async function deployStaging(
  tag: string,
  env: NodeJS.ProcessEnv,
  root = process.cwd(),
  run: DeployCommand = runCommand,
  expected?: string,
  peerDir = expected ? undefined : env.FACTORY_GATE_DIR?.trim(),
): Promise<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(tag))
    throw new StagingDeployError(
      `give the tag to deploy, as in v1.2.3 (got ${JSON.stringify(tag)})`,
    )
  const configured = env.FACTORY_RELEASE_CHECK_STAGING_DIR?.trim()
  const service = env.FACTORY_RELEASE_CHECK_STAGING_SERVICE?.trim()
  const remote = env.FACTORY_RELEASE_CHECK_STAGING_REMOTE?.trim() || 'origin'
  if (!configured) throw new StagingDeployError('FACTORY_RELEASE_CHECK_STAGING_DIR is not set')
  if (!service) throw new StagingDeployError('FACTORY_RELEASE_CHECK_STAGING_SERVICE is not set')
  if (!existsSync(configured) || !statSync(configured).isDirectory())
    throw new StagingDeployError(`${configured} is not a directory`)
  const dir = realpathSync(configured)
  if (dir === realpathSync(root))
    throw new StagingDeployError(
      "FACTORY_RELEASE_CHECK_STAGING_DIR is this checkout, not staging's",
    )
  const envFile = join(dir, '.env.local')
  if (!existsSync(envFile))
    throw new StagingDeployError(`${envFile} is missing, so the staging database is unknown`)
  if (PRODUCTION_UNITS.test(service))
    throw new StagingDeployError(`${service} is a production unit`)

  // Staging's own environment, and nothing of the caller's database.
  const own = parseEnv(readFileSync(envFile, 'utf8'))
  if (!own.DATABASE_URL) throw new StagingDeployError(`${envFile} names no DATABASE_URL`)
  const identity = databaseIdentity(own.DATABASE_URL)
  if (env.DATABASE_URL && identity === databaseIdentity(env.DATABASE_URL))
    throw new StagingDeployError("the staging database is the caller's; nothing was changed")
  checkStagingDatabases(env, !!expected, identity, peerDir)
  // The caller can be a dedicated worker or server. Only staging chooses its process roles.
  const inherited: NodeJS.ProcessEnv = expected
    ? {
        PATH: env.PATH,
        HOME: env.HOME,
        XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
        SSH_AUTH_SOCK: env.SSH_AUTH_SOCK,
      }
    : { ...env }
  delete inherited.FACTORY_SERVER_ONLY
  delete inherited.FACTORY_WORKER_ONLY
  delete inherited.FACTORY_JOBS
  const stagingEnv = { ...inherited, ...own }
  const step = async (args: [string, ...string[]], failure: string) => {
    try {
      return await run(args[0], args.slice(1), { cwd: dir, env: stagingEnv })
    } catch (error) {
      if (expected && args[0] === 'git' && (args[1] === 'fetch' || args[1] === 'rev-parse'))
        throw new StagingTagError(`could not read the staging tag ${tag}`)
      const why = error instanceof Error ? error.message : String(error)
      throw new StagingDeployError(`${failure}: ${why}`)
    }
  }

  await step(
    ['git', 'fetch', '--force', remote, `refs/tags/${tag}:refs/tags/${tag}`],
    `could not fetch ${tag} from ${remote}`,
  )
  await step(
    ['git', 'checkout', '--detach', `refs/tags/${tag}^{commit}`],
    `could not check out ${tag} in ${dir}`,
  )
  const commit = (await step(['git', 'rev-parse', 'HEAD'], 'could not read the commit')).trim()
  if (expected && commit !== expected)
    throw new StagingTagError('the tag moved before installation')
  await step(
    ['pnpm', 'install', '--frozen-lockfile'],
    `the install of ${tag} failed; the checkout is at ${commit}`,
  )
  await step(['pnpm', 'build'], `the build of ${tag} failed; the database was not migrated`)
  await step(
    ['pnpm', 'db:migrate'],
    `the migrations of ${tag} failed; ${service} was not restarted`,
  )
  if (expected) await step(['pnpm', 'db:check'], 'the staging migrations are incomplete')
  await step(['systemctl', '--user', 'restart', service], `could not restart ${service}`)
  return commit
}

/**
 * The staging deploy (`deployStaging`) when `FACTORY_RELEASE_CHECK_STAGING_DIR` names the staging checkout; nothing
 * otherwise, and the round only checks what staging serves.
 */
export function deployFromEnv(
  env: NodeJS.ProcessEnv,
  root = process.cwd(),
  run: DeployCommand = runCommand,
): ((tag: string) => Promise<void>) | undefined {
  if (!env.FACTORY_RELEASE_CHECK_STAGING_DIR?.trim()) return undefined
  return async (tag) => {
    await deployStaging(tag, env, root, run)
  }
}
