import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

import {
  type CronLock,
  isServerOnly,
  isWorkerOnly,
  mainProcessCronLock,
  mainProcessOnly,
} from './worker-only'

it('runs jobs and crons together in the single staging service', async () => {
  const unit = readFileSync('ops/systemd/loopfactory-staging.service', 'utf8')
  const roles = ['FACTORY_SERVER_ONLY', 'FACTORY_WORKER_ONLY', 'FACTORY_JOBS']
  try {
    vi.stubEnv('DATABASE_URL', 'postgres://factory:factory@localhost:1/staging')
    for (const role of roles) {
      const value = unit.match(new RegExp(`^Environment=${role}=(.*)$`, 'm'))?.[1]
      expect(value).toBeDefined()
      vi.stubEnv(role, value)
    }
    vi.resetModules()
    const { default: loaded } = await import('../../../loopzero.config')
    expect(loaded.jobs?.worker.enabled).toBe(true)
    expect(loaded.cron?.lock).toBeDefined()
    expect(await mainProcessOnly(async () => 'polled')()).toBe('polled')
  } finally {
    vi.unstubAllEnvs()
  }
})

it('takes staging jobs and no cron tick in a staging worker instance, whatever .env.local says', async () => {
  const unit = readFileSync('ops/systemd/loopfactory-staging-worker@.service', 'utf8')
  const start = unit.match(
    /^ExecStart=\/usr\/bin\/env (.+) @ROOT@\/node_modules\/\.bin\/loopzero start$/m,
  )
  expect(start).not.toBeNull()
  try {
    vi.stubEnv('DATABASE_URL', 'postgres://factory:factory@localhost:1/staging')
    vi.stubEnv('FACTORY_SERVER_ONLY', '1')
    vi.stubEnv('FACTORY_WORKER_ONLY', '0')
    vi.stubEnv('FACTORY_JOBS', 'off')
    const assigned: Record<string, string> = {}
    for (const assignment of start![1].split(' ')) {
      const [key, value] = assignment.split('=')
      assigned[key] = value
      vi.stubEnv(key, value)
    }
    // Every instance serves on a port of its own, never the panel's.
    expect(assigned.PORT).toBe('311%i')
    vi.resetModules()
    const { default: loaded } = await import('../../../loopzero.config')
    expect(loaded.jobs?.worker.enabled).toBe(true)
    const lock = loaded.cron?.lock as CronLock | undefined
    expect(await lock?.acquire('supervise', new Date())).toBe(false)
    expect(await mainProcessOnly(async () => 'polled')()).toBeUndefined()
  } finally {
    vi.unstubAllEnvs()
  }
})

describe('isServerOnly', () => {
  it('is on only for FACTORY_SERVER_ONLY=1', () => {
    expect(isServerOnly({ FACTORY_SERVER_ONLY: '1' })).toBe(true)
    for (const value of [undefined, '', '0', 'true', ' 1']) {
      expect(isServerOnly({ FACTORY_SERVER_ONLY: value }), String(value)).toBe(false)
    }
  })
})

describe('isWorkerOnly', () => {
  it('is on only for FACTORY_WORKER_ONLY=1', () => {
    expect(isWorkerOnly({ FACTORY_WORKER_ONLY: '1' })).toBe(true)
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1']) {
      expect(isWorkerOnly({ FACTORY_WORKER_ONLY: value }), String(value)).toBe(false)
    }
    expect(isWorkerOnly({})).toBe(false)
  })

  it('reads the process environment by default', () => {
    expect(isWorkerOnly()).toBe(process.env.FACTORY_WORKER_ONLY === '1')
  })
})

describe('mainProcessOnly', () => {
  it('runs the handler and returns what it returns in the main process', async () => {
    let ran = 0
    const run = mainProcessOnly(async () => (ran += 1), {})
    expect(await run()).toBe(1)
    expect(ran).toBe(1)
  })

  it('does not run the handler in a worker-only process', async () => {
    let ran = 0
    const run = mainProcessOnly(async () => (ran += 1), { FACTORY_WORKER_ONLY: '1' })
    expect(await run()).toBeUndefined()
    expect(ran).toBe(0)
  })

  it('lets the error of the handler through', async () => {
    const run = mainProcessOnly(async () => {
      throw new Error('boom')
    }, {})
    await expect(run()).rejects.toThrow('boom')
  })
})

describe('mainProcessCronLock', () => {
  const tick = new Date('2026-11-07T13:50:00Z')
  const shared = () => {
    const asked: string[] = []
    return {
      asked,
      lock: {
        acquire: async (name: string, at: Date) => {
          asked.push(`${name}@${at.toISOString()}`)
          return true
        },
      },
    }
  }

  it('never takes a tick in a worker-only process, so it cannot leave the main process without it', async () => {
    const { asked, lock } = shared()
    const ours = mainProcessCronLock(lock, { FACTORY_WORKER_ONLY: '1' })
    expect(await ours.acquire('knowledge-sync', tick)).toBe(false)
    expect(asked).toEqual([])
  })

  it('asks the shared lock in the main process, so two of them still fire a tick once', async () => {
    const { asked, lock } = shared()
    const ours = mainProcessCronLock(lock, {})
    expect(await ours.acquire('knowledge-sync', tick)).toBe(true)
    expect(asked).toEqual(['knowledge-sync@2026-11-07T13:50:00.000Z'])
  })

  it('says no when the shared lock says no', async () => {
    const ours = mainProcessCronLock({ acquire: async () => false }, {})
    expect(await ours.acquire('supervise', tick)).toBe(false)
  })
})
