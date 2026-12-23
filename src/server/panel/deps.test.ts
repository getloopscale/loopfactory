import { describe, expect, it, vi } from 'vitest'

vi.mock('../factory/deps', () => ({ githubAppFromEnv: () => ({}) }))

const release = vi.fn()
vi.mock('../db', () => ({
  getPool: () => ({ connect: async () => ({ release }) }),
  getDb: () => ({}),
}))
vi.mock('drizzle-orm/node-postgres', () => ({
  drizzle: () => ({ transaction: async (fn: (tx: unknown) => unknown) => fn({}) }),
}))

import { AHEAD_OF_RUNS } from '../factory/job-backend'
import { doctorDeps, proofDeps, proofStartDeps } from './deps'

describe('the sandbox provider for repository health', () => {
  it.each(['vercel', 'docker'] as const)('uses the same %s selection as the proof', (provider) => {
    const env = { FACTORY_SANDBOX: provider }
    expect(doctorDeps(env).provider).toBe(provider)
    expect(doctorDeps(env).provider).toBe(proofDeps(env).provider)
  })

  it('does not guess a provider when configuration is invalid', () => {
    expect(doctorDeps({ FACTORY_SANDBOX: 'invalid' }).provider).toBeUndefined()
  })
})

describe('proofStartDeps', () => {
  it('queues the proof ahead of the queued runs, keeping its idempotency key', async () => {
    const enqueueInTransaction = vi.fn(async () => undefined)
    const deps = proofStartDeps({ enqueueInTransaction } as never)
    const job = { repository: 'Owner/Repo', at: '2026-11-18T16:47:00.000Z' }
    await deps.inTransaction(async (_tx, enqueue) => {
      await enqueue(job as never)
    })
    expect(enqueueInTransaction).toHaveBeenCalledWith(expect.anything(), 'prove-checks', job, {
      idempotencyKey: 'prove-checks-owner/repo-2026-11-18T16:47:00.000Z',
      ...AHEAD_OF_RUNS,
    })
  })
})
