import type { Proposal } from '../../shared/overlay'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { repository } from '../db/schema'
import { propose, ownerAction, overlayDetail } from '../overlay/store'
import { eq } from 'drizzle-orm'
import { candidateForCheck, recordCandidatePass, candidateFingerprint } from '../evals/overlay'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { loadRepoConfig } from '../factory/repo-config'

vi.mock('../factory/deps', async (original) => ({
  ...(await original<typeof import('../factory/deps')>()),
  factoryDeps: (env: NodeJS.ProcessEnv) => ({
    merger: () => (env.FACTORY_MERGER ? { name: env.FACTORY_MERGER } : undefined),
    harness: (labels: string[]) => ({
      name: labels.find((label) => label.startsWith('harness:'))?.slice(8) ?? 'test-agent',
    }),
  }),
}))
beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query('truncate table repository restart identity cascade')
  await getDb()
    .insert(repository)
    .values([
      { fullName: 'paulo/app', enabled: true },
      { fullName: 'paulo/other', enabled: true },
    ])
})
afterAll(() => getStorageManager().dispose())

const name = 'paulo/app'
const proposal: Proposal = {
  proposer: 'specialist',
  specialist: 'builder',
  mode: 'auto',
  reason: 'Repeated finding',
  change: { instructions: { builder: 'Use fixtures' } },
  evidence: { tasks: [1], findings: [] },
}

it('refuses an adjustment that removes a check and records why', async () => {
  const db = getDb()
  for (const proposer of ['specialist', 'person'] as const) {
    const row = await propose(db, name, { ...proposal, proposer, change: { checks: [] } })
    expect(row.state).toBe('refused')
    expect(row.decision).toContain('remove')
  }
  expect((await loadRepoConfig(db, name)).checks).toBeUndefined()
})
it('serializes automatic proposals and preserves an unrelated edit on undo', async () => {
  const db = getDb()
  const rows = await Promise.all([
    propose(db, name, proposal),
    propose(db, name, { ...proposal, change: { costLimitUsd: 4 } }),
  ])
  expect(rows.map((r) => r.state).sort()).toEqual(['applied', 'proposed'])
  const active = rows.find((r) => r.state === 'applied')!
  await db
    .update(repository)
    .set({ fixes: ['format'] })
    .where(eq(repository.fullName, name))
  await ownerAction(db, name, active.id, 'undo')
  expect(await loadRepoConfig(db, name)).toMatchObject({
    fixes: ['format'],
    overlay: undefined,
  })
})
it('requires a candidate-specific evaluation and owner application on the factory', async () => {
  const db = getDb()
  const repo = FACTORY_REPOSITORY
  await db.insert(repository).values({ fullName: repo, enabled: true })
  const row = await propose(db, repo, proposal)
  expect(row.state).toBe('proposed')
  await expect(ownerAction(db, repo, row.id, 'apply')).rejects.toThrow('evals:check')
  const candidate = await candidateForCheck(db, String(row.id))
  const fingerprint = await candidateFingerprint(db, candidate)
  await recordCandidatePass(db, candidate, fingerprint, new Set(['builder']))
  const project = (await db.select().from(repository).where(eq(repository.fullName, repo)))[0]
  const eligible = async () => (await overlayDetail(db, project)).history[0].evaluated
  expect(await eligible()).toBe(true)
  vi.stubEnv('FACTORY_MODEL_BUILDER', 'test-agent:changed')
  try {
    expect(await eligible()).toBe(false)
    await expect(ownerAction(db, repo, row.id, 'apply')).rejects.toThrow('evals:check')
  } finally {
    vi.unstubAllEnvs()
  }
  vi.stubEnv('FACTORY_LENS_MODE', process.env.FACTORY_LENS_MODE === 'off' ? 'auto' : 'off')
  try {
    expect(await eligible()).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
  await db.update(repository).set({ harness: 'codex' }).where(eq(repository.fullName, repo))
  expect(await eligible()).toBe(false)
  await expect(ownerAction(db, repo, row.id, 'apply')).rejects.toThrow('evals:check')
  await db.update(repository).set({ harness: null }).where(eq(repository.fullName, repo))
  const other = await propose(db, repo, proposal)
  await expect(ownerAction(db, repo, other.id, 'apply')).rejects.toThrow('evals:check')
  expect((await loadRepoConfig(db, repo)).overlay).toBeUndefined()
  await ownerAction(db, repo, row.id, 'apply')
  await expect(
    recordCandidatePass(db, candidate, fingerprint, new Set(['builder'])),
  ).rejects.toThrow('proposal')
  expect((await loadRepoConfig(db, repo)).overlay?.instructions).toEqual(
    proposal.change.instructions,
  )
})

it('binds merger approval to the evaluated role even when its engine matches the builder', async () => {
  const db = getDb()
  const repo = FACTORY_REPOSITORY
  await db.insert(repository).values({ fullName: repo, enabled: true })
  vi.stubEnv('FACTORY_MERGER', undefined)
  try {
    const row = await propose(db, repo, {
      ...proposal,
      change: { instructions: { merger: 'Keep both flags' } },
    })
    expect(row.state).toBe('proposed')
    const candidate = await candidateForCheck(db, String(row.id))
    const print = await candidateFingerprint(db, candidate)
    await expect(recordCandidatePass(db, candidate, print, new Set(['builder']))).rejects.toThrow(
      'merger',
    )
    await recordCandidatePass(db, candidate, print, new Set(['merger']))
    vi.stubEnv('FACTORY_MERGER', 'test-agent')
    await expect(ownerAction(db, repo, row.id, 'apply')).rejects.toThrow('evals:check')
    vi.stubEnv('FACTORY_MERGER', undefined)
    await ownerAction(db, repo, row.id, 'apply')
    expect((await loadRepoConfig(db, repo)).overlay?.instructions.merger).toBe('Keep both flags')
  } finally {
    vi.unstubAllEnvs()
  }
})
