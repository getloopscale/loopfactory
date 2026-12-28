import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { TOKEN_LIFE_LEFT_MS } from '../github/app'
import { CREDENTIAL_RENEWAL_MS } from './credential-renewal'
import { JOB_SHUTDOWN_WAIT_MS } from './drain'
import { MAX_RUN_MS } from './run-limit'
import { DEFAULT_TIMEOUTS } from './run'
import { isWorkerOnly } from './worker-only'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the single staging service', () => {
  const unit = readFileSync('ops/systemd/loopfactory-staging.service', 'utf8')

  const defaults = parseEnv(
    Array.from(unit.matchAll(/^Environment=(.+)$/gm), (match) => match[1]).join('\n'),
  )

  async function stagingConfig(jobs = defaults.FACTORY_JOBS) {
    vi.stubEnv('DATABASE_URL', 'postgres://localhost:1/factory_staging')
    vi.stubEnv('FACTORY_JOBS', jobs)
    vi.stubEnv('FACTORY_SERVER_ONLY', '1')
    vi.stubEnv('FACTORY_WORKER_ONLY', '1')
    const start = unit.match(
      /^ExecStart=\/usr\/bin\/env (.+) @ROOT@\/node_modules\/\.bin\/loopzero start$/m,
    )
    if (!start) throw new Error('Expected the staging unit to launch LoopZero through env')
    for (const assignment of start[1].split(' ')) {
      const [key, value] = assignment.split('=')
      vi.stubEnv(key, value)
    }
    vi.resetModules()
    return (await import('../../../loopzero.config')).default
  }

  it('serves the panel and crons and polls the staging queue even with inherited role flags', async () => {
    const loaded = await stagingConfig()
    expect(loaded.storage).toMatchObject({ databases: { main: { database: 'factory_staging' } } })
    expect(loaded.jobs?.backend).toBeDefined()
    expect(loaded.jobs?.worker.enabled).toBe(true)
    expect(loaded.cron?.lock).toBeDefined()
    expect(isWorkerOnly()).toBe(false)
  })

  it('requires the staging checkout environment and checks migrations before starting', () => {
    expect(defaults.DATABASE_URL).toBe('')
    expect(unit).toMatch(/^WorkingDirectory=@ROOT@$/m)
    expect(unit).toMatch(/^EnvironmentFile=@ROOT@\/\.env\.local$/m)
    expect(unit).toMatch(/^ExecStartPre=@NODE_BIN@\/pnpm run db:check$/m)
    expect(defaults.FACTORY_SERVER_ONLY).toBe('0')
    expect(defaults.FACTORY_WORKER_ONLY).toBe('0')
    expect(defaults.FACTORY_JOBS).toBe('on')
  })

  it('allows the worker to drain its active run on restart', () => {
    const minutes = unit.match(/^TimeoutStopSec=(\d+)min$/m)?.[1]
    expect(Number(minutes) * 60_000).toBeGreaterThan(JOB_SHUTDOWN_WAIT_MS)
    expect(unit).toMatch(/^KillMode=mixed$/m)
  })

  it('runs its worker even when its environment file switches jobs off', async () => {
    const loaded = await stagingConfig('off')
    expect(loaded.jobs?.backend).toBeDefined()
    expect(loaded.jobs?.worker.enabled).toBe(true)
    expect(loaded.cron?.lock).toBeDefined()
    expect(isWorkerOnly()).toBe(false)
  })
})

describe('a staging worker instance', () => {
  const unit = readFileSync('ops/systemd/loopfactory-staging-worker@.service', 'utf8')
  const defaults = parseEnv(
    Array.from(unit.matchAll(/^Environment=(.+)$/gm), (match) => match[1]).join('\n'),
  )

  it('reads only the staging checkout’s database and checks migrations before starting', () => {
    expect(defaults.DATABASE_URL).toBe('')
    expect(unit).toMatch(/^WorkingDirectory=@ROOT@$/m)
    expect(unit).toMatch(/^EnvironmentFile=@ROOT@\/\.env\.local$/m)
    expect(unit).toMatch(/^ExecStartPre=@NODE_BIN@\/pnpm run db:check$/m)
    expect(unit).not.toMatch(/54329\/factory/)
  })

  it('drains its active run on restart', () => {
    const minutes = unit.match(/^TimeoutStopSec=(\d+)min$/m)?.[1]
    expect(Number(minutes) * 60_000).toBeGreaterThan(JOB_SHUTDOWN_WAIT_MS)
    expect(unit).toMatch(/^KillMode=mixed$/m)
  })
})

// A restart must let the run in progress finish (getloopscale/loopzero#1292). Four places have to agree on that,
// and each one alone looks right; these tests fail when one of them drifts from the others.

describe('a restart of a process that runs tasks', () => {
  it('tells loopzero how long to wait, in a key its config schema keeps', async () => {
    // loopzero before 0.79 dropped the key without a word, and the types did not catch it either.
    vi.stubEnv('DATABASE_URL', 'postgres://factory:factory@localhost:1/factory')
    vi.stubEnv('FACTORY_JOBS', '')
    vi.resetModules()
    const { default: loaded } = await import('../../../loopzero.config')

    expect(loaded.jobs?.worker.shutdownTimeoutMs).toBe(JOB_SHUTDOWN_WAIT_MS)
  })

  it('keeps the queue and the cron lock in a server-only process, and takes no job there', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://factory:factory@localhost:1/factory')
    vi.stubEnv('FACTORY_JOBS', '')
    vi.stubEnv('FACTORY_SERVER_ONLY', '1')
    vi.resetModules()
    const { default: loaded } = await import('../../../loopzero.config')

    expect(loaded.jobs?.worker.enabled).toBe(false)
    expect(loaded.jobs?.backend).toBeDefined()
    expect(loaded.cron?.lock).toBeDefined()
  })

  it('lets a run last long enough for a builder, slow checks, a review, a rework and the checks again', () => {
    expect(DEFAULT_TIMEOUTS.sandboxMs).toBe(90 * 60_000)
  })

  it('renews the GitHub token while a run works, so the one it holds has half an hour left at least', () => {
    // A token comes from installationToken with up to an hour left, and is held at most one renewal more.
    const oldestHeld = 60 * 60_000 - TOKEN_LIFE_LEFT_MS + CREDENTIAL_RENEWAL_MS
    expect(60 * 60_000 - oldestHeld).toBeGreaterThanOrEqual(30 * 60_000)
  })

  it('waits for the largest limit an owner may save for a repository', () => {
    expect(JOB_SHUTDOWN_WAIT_MS).toBeGreaterThan(MAX_RUN_MS)
  })

  it('waits for a run longer than a run can last, since its sandbox stops it at the latest', () => {
    expect(JOB_SHUTDOWN_WAIT_MS).toBeGreaterThan(DEFAULT_TIMEOUTS.sandboxMs)
  })
})

it('defaults production to auto and overrides inherited self-deployment on staging', () => {
  const production = readFileSync('ops/systemd/loopfactory.service', 'utf8')
  const staging = readFileSync('ops/systemd/loopfactory-staging.service', 'utf8')
  expect(production).toMatch(/^Environment=FACTORY_SELF_DEPLOY_MODE=auto$/m)
  expect(staging).toMatch(/^ExecStart=\/usr\/bin\/env .*FACTORY_SELF_DEPLOY_MODE=off /m)
})
