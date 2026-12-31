import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'

import { exportTrace } from './export'
import {
  deferSeconds,
  EXPORT_MAX_ATTEMPTS,
  PROBE_GAP_MS,
  sendUnderLimit,
  WAIT_SPREAD_MS,
} from './rate-limit'
import { admitTrace, closeGate, openGate, readGate } from './rate-limit-store'

const NOW = new Date('2026-12-30T10:00:00Z')
const at = (ms: number) => new Date(NOW.getTime() + ms)
const HOST = '127.0.0.1'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query('truncate table setting')
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())
afterAll(async () => {
  await getPool().query('truncate table setting')
  await getStorageManager().dispose()
})

describe('the gate every process reads', () => {
  it('closes for the wait a refusal asked for, and is never shortened', async () => {
    expect(await closeGate(getDb(), HOST, 30_000, NOW)).toEqual(at(30_000))
    expect(await closeGate(getDb(), HOST, 5_000, at(1_000))).toEqual(at(30_000))
    expect(await admitTrace(getDb(), HOST, at(10_000))).toEqual({
      kind: 'wait',
      until: at(30_000),
    })
  })

  it('lets one of the exports that ask at once probe once it ended', async () => {
    await closeGate(getDb(), HOST, 30_000, NOW)

    const answers = await Promise.all(
      Array.from({ length: 10 }, () => admitTrace(getDb(), HOST, at(30_000))),
    )

    expect(answers.filter((a) => a.kind === 'go')).toEqual([{ kind: 'go', probe: true }])
    expect(answers.filter((a) => a.kind === 'wait')).toHaveLength(9)
    for (const a of answers.filter((a) => a.kind === 'wait')) {
      expect(a).toEqual({ kind: 'wait', until: at(30_000 + PROBE_GAP_MS) })
    }
  })

  it('opens once its destination accepted, and leaves another destination alone', async () => {
    await closeGate(getDb(), HOST, 30_000, NOW)
    await openGate(getDb(), 'other.example.com')
    expect(await readGate(getDb())).not.toBeNull()

    await openGate(getDb(), HOST)
    expect(await readGate(getDb())).toBeNull()
    expect(await admitTrace(getDb(), HOST, NOW)).toEqual({ kind: 'go', probe: false })
  })
})

describe('100 exports against a LoopTrace that limits for a minute', () => {
  let server: Server
  let base: string
  let clock: number
  const requests: { at: number; status: number }[] = []

  beforeEach(async () => {
    requests.length = 0
    clock = NOW.getTime()
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const limited = clock - NOW.getTime() < 60_000
        requests.push({ at: clock, status: limited ? 429 : 200 })
        res.statusCode = limited ? 429 : 200
        if (limited) res.setHeader('retry-after', '30')
        res.end('{}')
      })
    })
    await new Promise<void>((ok) => server.listen(0, HOST, ok))
    base = `http://${HOST}:${(server.address() as AddressInfo).port}/v1/lens`
  })
  afterEach(async () => {
    await new Promise((ok) => server.close(ok))
  })

  it('all end sent, none failed, at most one request a second during the limit', async () => {
    type Job = { id: number; availableAt: number; attempts: number; spent: number }
    const queue: Job[] = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      availableAt: NOW.getTime(),
      attempts: 0,
      spent: 0,
    }))
    const sent = new Set<number>()
    const failed: number[] = []
    const env = { FACTORY_TRACE_BASE_URL: base }

    // One worker on a virtual clock; the gate is the one in Postgres and the requests are real.
    while (queue.length > 0) {
      queue.sort((a, b) => a.availableAt - b.availableAt || a.id - b.id)
      const job = queue.shift()!
      clock = Math.max(clock + 50, job.availableAt)
      job.attempts++
      try {
        const result = await sendUnderLimit(HOST, () => exportTrace({ id: job.id }, env), {
          now: () => new Date(clock),
          admit: (d, now) => admitTrace(getDb(), d, now),
          close: (d, waitMs, now) => closeGate(getDb(), d, waitMs, now),
          open: (d) => openGate(getDb(), d),
          async defer(until, now) {
            const delay = deferSeconds(until, now, (job.id * 7919) % WAIT_SPREAD_MS)
            queue.push({
              id: job.id,
              availableAt: now.getTime() + delay * 1000,
              attempts: 0,
              spent: job.spent + job.attempts - 1,
            })
          },
        })
        if (result.kind === 'done' && result.sent) sent.add(job.id)
      } catch {
        if (job.spent + job.attempts >= EXPORT_MAX_ATTEMPTS) failed.push(job.id)
        else queue.push({ ...job, availableAt: clock + 1_000 })
      }
    }

    expect(failed).toEqual([])
    expect(sent.size).toBe(100)
    const firstRefusal = requests.find((r) => r.status === 429)!.at
    const duringLimit = requests.filter(
      (r) => r.at >= firstRefusal && r.at < NOW.getTime() + 60_000,
    )
    for (const r of duringLimit) {
      expect(duringLimit.filter((o) => o.at >= r.at && o.at < r.at + 1_000)).toHaveLength(1)
    }
    expect(await readGate(getDb())).toBeNull()
  })
})
