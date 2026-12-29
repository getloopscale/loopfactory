import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'

import { z } from 'zod'

import type { SetupReport } from '../../shared/panel'
import { RETIRED_STAGING } from '../panel/retired-credentials'

import type { PreflightFailure } from './decide'
import { stagingHeaders, type StagingAccess } from './session'

/**
 * Before a round's first agent, staging is moved to the round's release and must serve the commit of its tag
 * (#1143). A staging that serves another build, or will not say which, makes every finding describe code the
 * round is not about, so the round ends `blocked` with the reason instead.
 */

/** How long staging has to answer with the tag's commit after a deploy restarted it. */
export const HEALTH_WAIT_MS = 120_000
/** One read of `/api/health`. */
export const HEALTH_READ_MS = 5_000
/** A deploy installs and builds a release: long, but not unbounded. */
export const DEPLOY_LIMIT_MS = 30 * 60_000

export type Served = { commit: string | null } | { error: string }

export type StagingDeployment = {
  commit: string
  /** Run only after health confirms this commit, in the same validated staging checkout. */
  prune: () => Promise<void>
}

export type PreflightDeps = {
  /** Moves staging to the tag; nothing when no staging checkout is configured. Throws with why it failed. */
  deploy?: (tag: string) => Promise<StagingDeployment | void>
  /** What staging's `/api/health` says it serves. */
  served: () => Promise<Served>
  /** Staging's own Setup report, read once it serves the tag's commit. */
  setup: () => Promise<SetupRead>
  /** Staging's Repositories list, read once Setup has every prerequisite. */
  repositories: () => Promise<RepositoriesRead>
  /** The test repositories the agents are told to stay on. */
  testRepositories: string[]
  canary: (repository: string) => Promise<string | undefined>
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
): Promise<PreflightFailure | undefined> {
  // A thrown error and a reported failure at the same step share an environment issue.
  let step: PreflightFailure['step'] = 'deploy'
  try {
    const deployment = await deps.deploy?.(round.tag)

    step = 'health'
    const now = deps.now ?? Date.now
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const deadline = now() + (deps.deploy ? (deps.waitMs ?? HEALTH_WAIT_MS) : 0)
    for (;;) {
      const reason = servedReason(await deps.served(), round)
      if (!reason) break
      if (now() >= deadline) return { step, reason }
      await sleep(2_000)
    }

    if (deployment && deployment.commit === round.sha) await deployment.prune()

    step = 'setup'
    const missing = setupReason(await deps.setup())
    if (missing) return { step, reason: missing }

    step = 'repositories'
    const selected = selectRepository(await deps.repositories(), deps.testRepositories)
    if ('error' in selected) return { step, reason: selected.error }

    step = 'canary'
    const reason = await deps.canary(selected.repository)
    return reason ? { step, reason } : undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const reason =
      step === 'deploy' ? `staging could not be deployed to ${round.tag}: ${message}` : message
    return { step, reason }
  }
}

const REPOSITORIES_VIEW = z.object({
  repositories: z.array(
    z.object({ fullName: z.string(), reachable: z.boolean(), enabled: z.boolean() }),
  ),
  error: z.string().nullable().optional(),
  notConfigured: z.string().optional(),
})
export type RepositoriesRead =
  Pick<z.infer<typeof REPOSITORIES_VIEW>, 'repositories'> | { error: string }

/** A canary creates real work, so only an explicitly named test repository is eligible. */
export function selectRepository(
  read: RepositoriesRead,
  testRepositories: string[],
): { repository: string } | { error: string } {
  if (!('repositories' in read))
    return { error: `staging's repositories could not be read: ${read.error}` }
  if (!testRepositories.length)
    return { error: 'No test repository is configured for the staging canary.' }
  const wanted = testRepositories.map((name) => name.toLowerCase())
  const match = read.repositories.find(
    (r) => r.reachable && r.enabled && wanted.includes(r.fullName.toLowerCase()),
  )
  if (match) return { repository: match.fullName }
  return {
    error: `Staging has no enabled, reachable test repository among ${testRepositories.join(', ')}.`,
  }
}

/**
 * Reads staging's Repositories list with the round's machine key, bounded in time. A list the panel says it could not build (no App,
 * or GitHub not answering) is an error with that reason, never an empty list.
 */
export async function readRepositories(
  access: StagingAccess,
  fetcher: typeof fetch = fetch,
  limitMs = SETUP_READ_MS,
): Promise<RepositoriesRead> {
  try {
    const response = await fetcher(new URL('/api/panel/repositories', access.url), {
      headers: stagingHeaders(access),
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
 * repositories, an accepted webhook delivery and the webhook secret, and a sandbox for the agents. Staging's own
 * Setup page says whether each is there; a round on a staging without them finds only the missing configuration.
 */
export const PREREQUISITES = ['github', 'webhook', 'secret', 'sandbox'] as const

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
    return item.status !== 'ok' ? [`${item.label}: ${item.detail}`] : []
  })
  if (missing.length === 0) return undefined
  return `staging is not set up for a journey: ${missing.join(' ')}`
}

/** One read of `/api/panel/setup` with the key; Setup probes GitHub and the sandbox, so it gets longer. */
export const SETUP_READ_MS = 30_000

/**
 * Reads staging's Setup report with the round's machine key, bounded in time. An error names what the panel
 * answered, never the key.
 */
export async function readSetup(
  access: StagingAccess,
  fetcher: typeof fetch = fetch,
  limitMs = SETUP_READ_MS,
): Promise<SetupRead> {
  try {
    const response = await fetcher(new URL('/api/panel/setup', access.url), {
      headers: stagingHeaders(access),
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
): Promise<Served> {
  try {
    const response = await fetcher(new URL('/api/health', url), {
      signal: AbortSignal.timeout(limitMs),
    })
    if (!response.ok) return { error: `/api/health answered ${response.status}` }
    const body = (await response.json()) as { commit?: unknown }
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

/** Thrown when staging was not deployed; the message says why and what was left changed. */
export class StagingDeployError extends Error {
  constructor(reason: string) {
    super(`staging was not deployed: ${reason}`)
    this.name = 'StagingDeployError'
  }
}

export class StagingReadError extends StagingDeployError {}

const PRODUCTION_UNITS = /^(loopfactory(\.service)?|loopfactory-worker@.*|loopfactory-feeder.*)$/

/**
 * Moves staging to one release (#1143): fetches the tag into the staging checkout, checks it out, installs, builds
 * (which records the commit `/api/health` reports), migrates the staging database and restarts the staging service
 * and its workers.
 * Production is never touched: the checkout, the service and the database are staging's own, named by the
 * environment, and a deploy that cannot tell them apart from production's changes nothing.
 *
 *   FACTORY_RELEASE_CHECK_STAGING_DIR      the staging checkout (not this one)
 *   FACTORY_RELEASE_CHECK_STAGING_SERVICE  its systemd user unit, restarted after the build with the instances of
 *                                          its worker template (`<service>-worker@<n>.service`), when there are any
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
): Promise<StagingDeployment> {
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
  if (own.DATABASE_URL === env.DATABASE_URL)
    throw new StagingDeployError("the staging database is the caller's; nothing was changed")
  // The caller can be a dedicated worker or server. Only staging chooses its process roles.
  // Gate commands need the host tools and user bus, never the production service's credentials.
  const inherited: NodeJS.ProcessEnv = expected
    ? {
        PATH: env.PATH,
        HOME: env.HOME,
        XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
      }
    : { ...env }
  delete inherited.FACTORY_SERVER_ONLY
  delete inherited.FACTORY_WORKER_ONLY
  delete inherited.FACTORY_JOBS
  // The machine keys reach staging only as a bearer, never through a command's environment (#1756).
  // Nor the retired tokens: without their keys beside them, staging's own startup refuses them.
  for (const { old, key } of RETIRED_STAGING) {
    delete inherited[key]
    delete inherited[old]
  }
  const stagingEnv = { ...inherited, ...own }
  const step = async (args: [string, ...string[]], failure: string) => {
    try {
      return await run(args[0], args.slice(1), { cwd: dir, env: stagingEnv })
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      if (expected && args[0] === 'git') throw new StagingReadError(`${failure}: ${why}`)
      throw new StagingDeployError(`${failure}: ${why}`)
    }
  }

  await step(
    ['git', 'fetch', '--force', remote, `refs/tags/${tag}:refs/tags/${tag}`],
    `could not fetch ${tag} from ${remote}`,
  )
  const ref = `refs/tags/${tag}^{commit}`
  if (expected) {
    const tagged = (await step(['git', 'rev-parse', ref], 'could not read the tag')).trim()
    if (tagged !== expected) throw new StagingReadError('The tag moved before the staging checkout')
  }
  await step(
    ['git', 'checkout', '--detach', expected ?? ref],
    `could not check out ${tag} in ${dir}`,
  )
  const commit = (await step(['git', 'rev-parse', 'HEAD'], 'could not read the commit')).trim()
  if (expected && commit !== expected)
    throw new StagingReadError('The tag moved before the staging build')
  await step(
    ['pnpm', 'install', '--frozen-lockfile'],
    `the install of ${tag} failed; the checkout is at ${commit}`,
  )
  await step(['pnpm', 'build'], `the build of ${tag} failed; the database was not migrated`)
  await step(
    ['pnpm', 'db:migrate'],
    `the migrations of ${tag} failed; ${service} was not restarted`,
  )
  // The loaded instances, and the enabled ones systemd may not have loaded (a worker's unit is wanted by
  // default.target), so a deploy never comes back with fewer workers than were configured.
  const loaded = await step(
    [
      'systemctl',
      '--user',
      'list-units',
      '--plain',
      '--no-legend',
      '--all',
      workerPattern(service),
    ],
    `could not list the workers of ${service}`,
  )
  const wanted = await step(
    ['systemctl', '--user', 'show', '--property=Wants', '--value', 'default.target'],
    `could not read the workers of ${service} enabled in default.target`,
  )
  const workers = stagingWorkers(service, loaded, wanted)
  // Without waiting: each one drains its own run, and the panel restarts meanwhile. A stopped one is started.
  if (workers.length > 0)
    await step(
      ['systemctl', '--user', 'restart', '--no-block', ...workers],
      `could not restart ${workers.join(', ')}`,
    )
  await step(['systemctl', '--user', 'restart', service], `could not restart ${service}`)
  return {
    commit,
    prune: async () => {
      await step(
        ['pnpm', 'run', '--if-present', 'assets:prune'],
        'staging asset cleanup failed',
      ).catch((error) => console.warn(error.message))
    },
  }
}

/**
 * The instances that take staging's jobs beside its service (#1359): `loopfactory-staging.service` has its
 * workers in `loopfactory-staging-worker@<n>.service` (`ops/systemd`).
 */
export const workerPattern = (service: string) =>
  `${service.replace(/\.service$/, '')}-worker@*.service`

/**
 * The staging workers: the first column of each line `systemctl list-units --plain --no-legend` printed, and the
 * units `systemctl show --property=Wants --value` listed. Only instances of the service's own worker template,
 * never a production unit, each once.
 */
export function stagingWorkers(service: string, listed: string, wanted = ''): string[] {
  const prefix = workerPattern(service).replace(/\*\.service$/, '')
  const candidates = [
    ...listed.split('\n').map((line) => line.trim().split(/\s+/)[0] ?? ''),
    ...wanted.split(/\s+/),
  ]
  const workers = candidates.filter(
    (unit) =>
      unit.startsWith(prefix) &&
      /^[^\s]+@[^\s]+\.service$/.test(unit) &&
      !PRODUCTION_UNITS.test(unit),
  )
  return [...new Set(workers)]
}

/**
 * The staging deploy (`deployStaging`) when `FACTORY_RELEASE_CHECK_STAGING_DIR` names the staging checkout; nothing
 * otherwise, and the round only checks what staging serves.
 */
export function deployFromEnv(
  env: NodeJS.ProcessEnv,
  root = process.cwd(),
  run: DeployCommand = runCommand,
): ((tag: string) => Promise<StagingDeployment>) | undefined {
  if (!env.FACTORY_RELEASE_CHECK_STAGING_DIR?.trim()) return undefined
  return (tag) => deployStaging(tag, env, root, run)
}
