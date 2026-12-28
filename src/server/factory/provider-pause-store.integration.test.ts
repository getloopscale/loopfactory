import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { changeAccount, prepareAccount, buildProgress } from '../panel/provider-account'
import { providerKey, saveKey, storedKey, sandboxKey, withSandboxAccount } from './provider-keys'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createQueueClient, createOutbox } from 'loopzero/server/jobs'
import { getStorageManager } from 'loopzero/server/storage'
import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { setting } from '../db/schema'

import prepareJob from '../jobs/prepare-e2b-account'
import { jobBackend } from './job-backend'
import { holdJob, type HeldJob } from './task-writer'
import { PROVIDER_PAUSE_MS } from './provider-pause'
import {
  admitSandbox,
  deferAfterRefusal,
  deferWhilePaused,
  endPause,
  pauseOnRefusal,
  PROVIDER_PAUSE_KEY,
  readPause,
  type DeferredJob,
} from './provider-pause-store'

const NOW = new Date('2026-11-19T04:34:00Z')
const at = (ms: number) => new Date(NOW.getTime() + ms)
const REFUSED = '403: team is blocked: credit_exhausted'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query('truncate table setting')
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterAll(async () => {
  await getPool().query('truncate table setting, loopzero_jobs')
  await getStorageManager().dispose()
})

describe('the pause every process reads', () => {
  it('starts when a run is refused for credit, and says so in the log', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await pauseOnRefusal(getDb(), REFUSED, NOW)

    expect(await readPause(getDb())).toEqual({
      until: at(PROVIDER_PAUSE_MS).toISOString(),
      since: NOW.toISOString(),
      reason: REFUSED,
    })
    expect(log.mock.calls.map((c) => JSON.parse(String(c[0])))).toContainEqual(
      expect.objectContaining({ event: 'sandbox_provider_paused', reason: REFUSED }),
    )
  })

  it('does not start on a failure of anything else', async () => {
    await pauseOnRefusal(getDb(), 'fetch failed', NOW)

    expect(await readPause(getDb())).toBeNull()
  })

  it('ends once a sandbox started, and says so in the log', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await endPause(getDb())

    expect(await readPause(getDb())).toBeNull()
    expect(log.mock.calls.map((c) => JSON.parse(String(c[0])))).toContainEqual(
      expect.objectContaining({ event: 'sandbox_provider_resumed', reason: REFUSED }),
    )
  })

  it('ends quietly when nothing was paused', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await endPause(getDb())

    expect(log).not.toHaveBeenCalled()
  })
})

describe('a run asking to start a sandbox', () => {
  it('goes when nothing is paused', async () => {
    expect(await admitSandbox(getDb(), NOW)).toEqual({ kind: 'go' })
  })

  it('waits while the pause lasts', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)

    expect(await admitSandbox(getDb(), at(60_000))).toEqual({
      kind: 'wait',
      until: at(PROVIDER_PAUSE_MS),
      reason: REFUSED,
    })
  })

  it('is the one probe once the pause ended, and every other run waits another cool-down', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)
    const ended = at(PROVIDER_PAUSE_MS + 1)

    const [first, second] = await Promise.all([
      admitSandbox(getDb(), ended),
      admitSandbox(getDb(), ended),
    ])

    const kinds = [first.kind, second.kind].sort()
    expect(kinds).toEqual(['go', 'wait'])
    const waited = [first, second].find((a) => a.kind === 'wait')
    expect(waited).toMatchObject({ until: new Date(ended.getTime() + PROVIDER_PAUSE_MS) })
  })
})

describe('refusals that arrive together', () => {
  it('keep when the pause started and the latest end, whatever order they write in', async () => {
    const times = [NOW, at(1_000), at(2_000)]

    await Promise.all([
      pauseOnRefusal(getDb(), REFUSED, times[2]),
      pauseOnRefusal(getDb(), REFUSED, times[0]),
      pauseOnRefusal(getDb(), REFUSED, times[1]),
    ])

    const pause = await readPause(getDb())
    expect(pause?.until).toBe(at(2_000 + PROVIDER_PAUSE_MS).toISOString())
    expect(Date.parse(pause!.since)).toBeLessThanOrEqual(at(2_000).getTime())
  })

  it('all queue their jobs again for after the pause', async () => {
    const enqueue = vi.fn(async () => {})
    const jobs = [1, 2, 3].map((n) => ({
      name: 'run-task',
      input: { taskId: n },
      taskId: n,
    }))

    await Promise.all(jobs.map((j) => pauseOnRefusal(getDb(), REFUSED, NOW)))
    await Promise.all(
      jobs.map((j) => deferAfterRefusal(getDb(), j, { enqueue, now: NOW, spreadMs: 0 })),
    )

    expect(enqueue).toHaveBeenCalledTimes(3)
  })
})

describe('a job taken while the provider is paused', () => {
  const job: DeferredJob = { name: 'run-task', input: { taskId: 41, feedback: 'x' }, taskId: 41 }

  it('is queued again, unchanged, for after the pause, and does not run', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)
    const enqueue = vi.fn(async () => {})

    const deferred = await deferWhilePaused(getDb(), job, { enqueue, now: at(60_000), spreadMs: 0 })

    expect(deferred).toBe(true)
    expect(enqueue).toHaveBeenCalledWith({
      name: 'run-task',
      input: { taskId: 41, feedback: 'x' },
      idempotencyKey: `run-task-41-paused-${at(PROVIDER_PAUSE_MS).getTime()}-at-${at(60_000).getTime()}`,
      delaySeconds: (PROVIDER_PAUSE_MS - 60_000) / 1000,
    })
  })

  it('runs when nothing is paused', async () => {
    const enqueue = vi.fn(async () => {})

    expect(await deferWhilePaused(getDb(), job, { enqueue, now: NOW, spreadMs: 0 })).toBe(false)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('runs when what is stored is not a pause', async () => {
    await getDb().insert(setting).values({ key: PROVIDER_PAUSE_KEY, value: 'garbage' })
    const enqueue = vi.fn(async () => {})

    expect(await deferWhilePaused(getDb(), job, { enqueue, now: NOW, spreadMs: 0 })).toBe(false)
    const [row] = await getDb().select().from(setting).where(eq(setting.key, PROVIDER_PAUSE_KEY))
    expect(row.value).toBe('garbage')
  })
})

describe('a job whose sandbox the provider refused', () => {
  it('does not claim the probe when the pause already ended', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)
    const before = await readPause(getDb())

    await deferAfterRefusal(
      getDb(),
      { name: 'run-task', input: { taskId: 41 }, taskId: 41 },
      {
        enqueue: async () => {},
        now: at(PROVIDER_PAUSE_MS + 1_000),
        spreadMs: 0,
      },
    )

    expect(await readPause(getDb())).toEqual(before)
  })

  const job: DeferredJob = { name: 'run-task', input: { taskId: 41, mergeBase: true }, taskId: 41 }

  it('is queued again with its input for after the pause the refusal recorded', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)
    const enqueue = vi.fn(async () => {})

    await deferAfterRefusal(getDb(), job, { enqueue, now: NOW, spreadMs: 0 })

    expect(enqueue).toHaveBeenCalledWith({
      name: 'run-task',
      input: { taskId: 41, mergeBase: true },
      idempotencyKey: `run-task-41-paused-${at(PROVIDER_PAUSE_MS).getTime()}-at-${NOW.getTime()}`,
      delaySeconds: PROVIDER_PAUSE_MS / 1000,
    })
  })

  it('queues immediately when recovery already ended the pause', async () => {
    const enqueue = vi.fn(async () => {})

    await deferAfterRefusal(getDb(), job, { enqueue, now: NOW, spreadMs: 0 })

    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { taskId: 41, mergeBase: true },
        delaySeconds: 0,
      }),
    )
  })
})

describe('a run queued again for after the pause, on the real queue (#1356)', () => {
  const backend = () => jobBackend()
  const run: DeferredJob = { name: 'run-task', input: { taskId: 41 }, taskId: 41 }
  const enqueue: Parameters<typeof deferWhilePaused>[2]['enqueue'] = (job) => backend().enqueue(job)
  /** Time passes: every queued job is due. */
  const due = () =>
    getPool().query("update loopzero_jobs set available_at = now() - interval '1 second'")
  /** A worker takes the next job, as `loopzero start` does. */
  const take = async () => {
    const [lease] = await backend().dequeue({ batchSize: 1, lockSeconds: 120 })
    return lease
  }
  const queued = async () =>
    (await getPool().query<{ input: unknown }>('select input from loopzero_jobs')).rows

  beforeEach(async () => {
    await getPool().query('truncate table loopzero_jobs')
  })

  it('is taken by a worker once the pause has ended, after being queued again more than once', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)
    await backend().enqueue({ name: 'run-task', input: run.input })

    // Taken during the pause: queued again for its end.
    const first = await take()
    expect(await deferWhilePaused(getDb(), run, { enqueue, now: at(60_000), spreadMs: 0 })).toBe(
      true,
    )
    await backend().ack(first.jobId)
    // Taken again a moment before that end, as a worker whose clock is behind the queue's sees it: queued again.
    await due()
    const again = await take()
    expect(again.input).toEqual(run.input)
    expect(
      await deferWhilePaused(getDb(), run, {
        enqueue,
        now: at(PROVIDER_PAUSE_MS - 1_000),
        spreadMs: 0,
      }),
    ).toBe(true)
    await backend().ack(again.jobId)

    // The run is still queued: acknowledging the delivery that queued it again did not remove it.
    expect(await queued()).toEqual([{ input: run.input }])

    // The pause ends; a worker with room takes the run and is let through.
    await endPause(getDb())
    await due()
    const taken = await take()
    expect(taken?.input).toEqual(run.input)
    expect(await deferWhilePaused(getDb(), run, { enqueue, now: at(PROVIDER_PAUSE_MS) })).toBe(
      false,
    )
  })

  it('keeps a run held for an open terminal queued when it is taken again within the same minute', async () => {
    const minute = new Date('2026-11-19T04:34:10Z')
    await backend().enqueue({ name: 'run-task', input: run.input })
    const first = await take()
    await holdJob(run as HeldJob, { enqueue, now: minute })
    await backend().ack(first.jobId)
    await due()

    // Taken again before the minute is over, as a worker whose clock is behind the queue's sees it.
    const again = await take()
    await holdJob(run as HeldJob, { enqueue, now: new Date(minute.getTime() + 40_000) })
    await backend().ack(again.jobId)

    expect(await queued()).toEqual([{ input: run.input }])
    await due()
    expect((await take())?.input).toEqual(run.input)
  })

  it('keeps the run queued when a refused probe queues it again for the end it was queued for', async () => {
    await pauseOnRefusal(getDb(), REFUSED, NOW)
    await backend().enqueue({ name: 'run-task', input: run.input })
    const first = await take()
    await deferWhilePaused(getDb(), run, { enqueue, now: at(60_000), spreadMs: 0 })
    await backend().ack(first.jobId)
    await due()

    const again = await take()
    await deferAfterRefusal(getDb(), run, {
      enqueue,
      now: at(PROVIDER_PAUSE_MS - 1_000),
      spreadMs: 0,
    })
    await backend().ack(again.jobId)

    expect(await queued()).toEqual([{ input: run.input }])
  })
})

describe('an E2B account change', () => {
  const candidate = 'private-team-key'
  let dir: string
  let id: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'e2b-change-'))
    vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
    vi.stubEnv('FACTORY_SANDBOX', 'e2b')
    vi.stubEnv('E2B_API_KEY', 'old-team')
    vi.stubGlobal('fetch', async () => Response.json([]))
    await getPool().query('truncate loopzero_jobs')
    await pauseOnRefusal(getDb(), REFUSED)
    const queue = createQueueClient(jobBackend(), createOutbox())
    expect(await changeAccount('e2b', candidate, queue)).toEqual({ state: 'queued' })
    expect(await buildProgress(getDb())).toBe('queued')
    const jobs = await getPool().query('select input from loopzero_jobs')
    id = jobs.rows[0].input.id
    expect(jobs.rows).toEqual([{ input: { id } }])
    expect(JSON.stringify(jobs.rows)).not.toContain(candidate)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true })
  })

  it('finishes recovery after the worker published the key but lost its transaction', async () => {
    saveKey('e2b', candidate, process.env, id)
    const published = storedKey('e2b')
    const prepare = vi.fn(async () => {})
    await prepareAccount(id, true, prepare)
    expect(prepare).not.toHaveBeenCalled()
    expect(storedKey('e2b')).toEqual(published)
    expect(await readPause(getDb())).toBeNull()
    expect(await buildProgress(getDb())).toBeUndefined()
    expect(readdirSync(dir)).toEqual(['e2b'])
  })

  it('keeps a new team pause recorded in the activation millisecond when recovery runs', async () => {
    saveKey('e2b', candidate, process.env, id)
    const activated = new Date(storedKey('e2b')!.setAt)
    await withSandboxAccount(async () => {
      expect(sandboxKey('e2b')).toBe(candidate)
      await pauseOnRefusal(getDb(), REFUSED, activated)
    })
    await prepareAccount(id, true)
    expect(await readPause(getDb())).toMatchObject({
      since: activated.toISOString(),
      reason: REFUSED,
    })
    expect(await buildProgress(getDb())).toBeUndefined()
  })

  it('recovers an expired template lease through the real queue without rebuilding', async () => {
    const backend = jobBackend()
    const options = { maxAttemptsByName: { [prepareJob.name]: prepareJob.maxAttempts } }
    expect(await backend.dequeue(options)).toMatchObject([{ attempts: 1, input: { id } }])
    await getPool().query("update loopzero_jobs set locked_until=now()-interval '1 second'")
    const [delivery] = await backend.dequeue(options)
    expect(delivery?.attempts).toBe(2)
    const input = { id }
    await prepareJob.handler({
      input,
      inputs: [input],
      traceId: 'recovery',
      attempt: delivery.attempts,
      signal: new AbortController().signal,
      jobId: 'test-job',
      extendLease: async () => {},
      queue: undefined as never,
    })
    expect(await buildProgress(getDb())).toBe('failed')
    expect(providerKey('e2b')).toBe('old-team')
    expect(await readPause(getDb())).not.toBeNull()
    expect(readdirSync(dir)).toEqual([])
  })

  it.each(['admission', 'refusal', 'already resumed'])(
    'wakes a job racing activation at %s',
    async (timing) => {
      const recover = () => prepareAccount(id, false, async () => {})
      if (timing === 'already resumed') await recover()
      const defer = timing === 'admission' ? deferWhilePaused : deferAfterRefusal
      await defer(
        getDb(),
        { name: 'run-task', input: { taskId: 26 }, taskId: 26 },
        {
          enqueue: async (queued) => {
            if (timing !== 'already resumed') await recover()
            await jobBackend().enqueue(queued)
          },
        },
      )
      expect(providerKey('e2b')).toBe(candidate)
      expect(
        (
          await getPool().query(
            "select available_at <= now() as due from loopzero_jobs where name='run-task'",
          )
        ).rows,
      ).toEqual([{ due: true }])
    },
  )

  it('keeps the active key until both templates are ready, then wakes only paused jobs', async () => {
    await deferWhilePaused(
      getDb(),
      { name: 'run-task', taskId: 23, input: { taskId: 23 } },
      { enqueue: (job) => jobBackend().enqueue(job) },
    )
    await jobBackend().enqueue({ name: 'run-task', input: { taskId: 24 }, delaySeconds: 600 })
    await prepareAccount(id, false, async (key, progress) => {
      expect(key).toBe(candidate)
      for (const step of ['default', 'browser'] as const) {
        await progress(step)
        expect(await buildProgress(getDb())).toBe(step)
        expect(providerKey('e2b')).toBe('old-team')
        expect(await readPause(getDb())).not.toBeNull()
      }
    })
    expect(providerKey('e2b')).toBe(candidate)
    expect(await buildProgress(getDb())).toBeUndefined()
    expect(await readPause(getDb())).toBeNull()
    expect(
      (
        await getPool().query(
          "select input from loopzero_jobs where name='run-task' and available_at<=now()",
        )
      ).rows,
    ).toEqual([{ input: { taskId: 23 } }])
    expect(readdirSync(dir)).toEqual(['e2b'])
  })

  it('ignores a superseded delivery even when its last template succeeded', async () => {
    const old = id
    let replacement = ''
    await prepareAccount(old, false, async (_key, progress) => {
      await progress('browser')
      const queue = {
        enqueueInTransaction: async (_client: unknown, _name: string, input: { id: string }) => {
          replacement = input.id
        },
      }
      await changeAccount('e2b', 'newer-team-key', queue as never)
    })
    expect(providerKey('e2b')).toBe('old-team')
    expect(await buildProgress(getDb())).toBe('queued')
    await prepareAccount(replacement, false, async () => {})
    expect(providerKey('e2b')).toBe('newer-team-key')
    expect(readdirSync(dir)).toEqual(['e2b'])
  })

  it.each(['default', 'browser', 'interrupted'])(
    'keeps the old key and pause on %s failure',
    async (step) => {
      await prepareAccount(id, step === 'interrupted', async (_key, progress) => {
        await progress('default')
        if (step === 'browser') await progress('browser')
        throw new Error(candidate)
      })
      expect(providerKey('e2b')).toBe('old-team')
      expect(await buildProgress(getDb())).toBe('failed')
      expect(await readPause(getDb())).not.toBeNull()
      expect(readdirSync(dir)).toEqual([])
      expect(JSON.stringify((await getPool().query('select * from setting')).rows)).not.toContain(
        candidate,
      )
    },
  )
})
