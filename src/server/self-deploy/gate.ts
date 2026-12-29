import { spawn } from 'node:child_process'
import { realpathSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { stagingHeaders, type StagingAccess } from '../release-check/session'
import {
  deployStaging,
  StagingReadError,
  readServed,
  servedReason,
  HEALTH_WAIT_MS,
  type DeployCommand,
  type StagingDeployment,
} from '../release-check/staging'
import type { Version } from './tags'

export const GATE_MS = 15 * 60_000
const card = z.object({
  id: z.number().int().positive(),
  title: z.string(),
  stage: z.string().min(1),
})
const board = z.object({ tasks: z.array(card).nonempty() })
const detail = z.object({ task: card })
const queued = z.object({
  stage: z.string(),
  queue: z.object({ position: z.number().int().positive().nullable() }).nullable(),
})
const queue = z.object({
  tasks: z.array(
    queued.refine((row) => (row.stage === 'intake' ? row.queue !== null : row.queue === null)),
  ),
})

// The engineering board and its queue use the same owner-only task list.
export const GATE_JOURNEYS = [
  {
    name: 'board',
    path: () => '/api/panel/tasks',
    oracle: (body: unknown) => board.parse(body).tasks[0].id,
  },
  {
    name: 'task',
    path: (id: number) => '/api/panel/tasks/' + id,
    oracle: (body: unknown, id: number) => {
      if (detail.parse(body).task.id !== id) throw new Error('Wrong task')
      return id
    },
  },
  {
    name: 'queue',
    path: () => '/api/panel/tasks',
    oracle: (body: unknown, id: number) => {
      queue.parse(body)
      return id
    },
  },
] as const

/** Stop the entire command group, including children of pnpm, on expiry. */
function commands(signal: AbortSignal): DeployCommand {
  return (command, args, { cwd, env }) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const child = spawn(command, args, {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout.on('data', (chunk) => {
        output = (output + String(chunk)).slice(-1024 * 1024)
      })
      child.stderr.resume()
      const stop = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            /* already exited */
          }
        }
      }
      signal.addEventListener('abort', stop, { once: true })
      child.once('error', reject)
      child.once('close', (code) => {
        signal.removeEventListener('abort', stop)
        if (code === 0) resolve(output)
        else reject(new Error(command + ' exited ' + code))
      })
    })
}

type GateDeps = {
  deploy: (version: Version, signal: AbortSignal, run: DeployCommand) => Promise<StagingDeployment>
  fetch: typeof fetch
}

async function check(
  version: Version,
  access: StagingAccess,
  deps: GateDeps,
  checkTime: () => void,
  signal: AbortSignal,
  run: DeployCommand,
) {
  const { tag, commit } = version
  const deployment = await deps.deploy(version, signal, run)
  if (deployment.commit !== commit) throw new Error('Staging checked out a different commit')
  const request: typeof fetch = (input, init) => {
    signal.throwIfAborted()
    checkTime()
    return deps.fetch(input, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([signal, init?.signal ?? AbortSignal.timeout(15000)]),
    })
  }
  const verify = async () => {
    const served = await readServed(access.url, request)
    checkTime()
    return servedReason(served, { tag, sha: commit })
  }
  const until = Date.now() + HEALTH_WAIT_MS
  for (;;) {
    const why = await verify()
    if (!why) break
    if (Date.now() >= until) throw new Error(why)
    await sleep(2000, undefined, { signal })
  }
  await deployment.prune()
  let id = 0
  for (const journey of GATE_JOURNEYS) {
    const response = await request(new URL(journey.path(id), access.url), {
      headers: stagingHeaders(access),
    })
    if (response.status === 401 || response.status === 403)
      throw new Error(
        `${journey.name} answered ${response.status}: staging refused FACTORY_SELF_DEPLOY_STAGING_KEY (revoked, expired or not of scope self_deploy_gate)`,
      )
    if (!response.ok) throw new Error(journey.name + ' answered ' + response.status)
    try {
      id = journey.oracle(await response.json(), id)
    } catch {
      throw new Error(journey.name + ' failed its staging check')
    }
  }
  const why = await verify()
  if (why) throw new Error(why)
}

export async function runGate(version: Version, access: StagingAccess, deps: GateDeps) {
  const deadline = Date.now() + GATE_MS
  const controller = new AbortController()
  const execute = commands(controller.signal)
  let activeGit: string | undefined
  const timeoutError = () => {
    const reason = 'The staging gate exceeded 15 minutes'
    return activeGit ? new StagingReadError(reason + ' during git ' + activeGit) : new Error(reason)
  }
  // A busy event loop may deliver a completion before the overdue timer.
  const checkTime = () => {
    if (Date.now() >= deadline) throw timeoutError()
  }
  const run: DeployCommand = async (command, args, options) => {
    if (command === 'git') activeGit = args[0]
    try {
      checkTime()
      const output = await execute(command, args, options)
      checkTime()
      return output
    } finally {
      activeGit = undefined
    }
  }
  let timer: NodeJS.Timeout | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The deadline settles before a killed subprocess reports its exit.
      const error = timeoutError()
      reject(error)
      controller.abort(error)
    }, GATE_MS)
  })
  try {
    await Promise.race([check(version, access, deps, checkTime, controller.signal, run), limit])
  } finally {
    clearTimeout(timer)
  }
}

/** Why the gate refuses without its key: it reaches staging only with a key of its own scope (#1756). */
export const GATE_KEY_MISSING =
  'The gate needs FACTORY_SELF_DEPLOY_STAGING_KEY, a machine key of scope self_deploy_gate created on the staging panel'

export function gateSettings(env: NodeJS.ProcessEnv) {
  const staging = { ...env }
  const dedicated = env.FACTORY_SELF_DEPLOY_STAGING_DIR?.trim()
  const long =
    env.FACTORY_RELEASE_CHECK_MODE !== 'off' &&
    env.FACTORY_RELEASE_CHECK_STAGING_URL?.trim() &&
    env.FACTORY_RELEASE_CHECK_STAGING_KEY?.trim()
  if (dedicated) {
    for (const key of ['DIR', 'URL', 'SERVICE', 'REMOTE'])
      staging['FACTORY_RELEASE_CHECK_STAGING_' + key] = env['FACTORY_SELF_DEPLOY_STAGING_' + key]
  }
  // The gate's key is its own whichever staging it uses: the release check's key never stands in for it.
  const key = env.FACTORY_SELF_DEPLOY_STAGING_KEY?.trim()
  if (!key) throw new StagingReadError(GATE_KEY_MISSING)
  const url = staging.FACTORY_RELEASE_CHECK_STAGING_URL?.trim()
  const service = staging.FACTORY_RELEASE_CHECK_STAGING_SERVICE?.trim()
  if (!url || !service || !staging.FACTORY_RELEASE_CHECK_STAGING_DIR?.trim())
    throw new StagingReadError('The gate needs a staging checkout, service and URL')
  if (long) {
    const other = env.FACTORY_RELEASE_CHECK_STAGING_DIR?.trim()
    if (
      !dedicated ||
      new URL(url).origin === new URL(env.FACTORY_RELEASE_CHECK_STAGING_URL!).origin ||
      service.replace(/\.service$/, '') ===
        env.FACTORY_RELEASE_CHECK_STAGING_SERVICE?.trim().replace(/\.service$/, '')
    )
      throw new StagingReadError(
        'Configure FACTORY_SELF_DEPLOY_STAGING_DIR, SERVICE, URL and KEY for a separate gate instance',
      )
    if (other) {
      const database = (dir: string) =>
        parseEnv(readFileSync(join(dir, '.env.local'), 'utf8')).DATABASE_URL
      if (
        realpathSync(dedicated) === realpathSync(other) ||
        database(dedicated) === database(other)
      )
        throw new StagingReadError(
          'The gate and long round need separate staging checkouts and databases',
        )
    }
  }
  return { staging, url, key }
}

function readSettings(env: NodeJS.ProcessEnv) {
  try {
    return gateSettings(env)
  } catch (error) {
    if (error instanceof StagingReadError) throw error
    throw new StagingReadError('Cannot read staging settings: ' + String(error))
  }
}

export async function gateFromEnv(version: Version, env: NodeJS.ProcessEnv) {
  const { staging, url, key } = readSettings(env)
  return runGate(
    version,
    { url, key },
    {
      fetch,
      deploy: ({ tag, commit }, _signal, run) =>
        deployStaging(tag, staging, process.cwd(), run, commit),
    },
  )
}
