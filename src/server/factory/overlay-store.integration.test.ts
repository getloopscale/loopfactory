import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { overlayAdjustment } from '../db/schema'
import { ownerDecision, proposeAdjustment } from './overlay-store'
import { activeChanges } from './overlay'
import { loadRepoConfig } from './repo-config'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    "truncate repository restart identity cascade; insert into repository(full_name) values ('o/r'),('o/s')",
  )
})
afterAll(() => getStorageManager().dispose())
const actor = { proposer: 'specialist' as const, identity: 'builder coach' }
const input = {
  repository: 'o/r',
  why: 'Repeated failures',
  evidence: ['task 1'],
  mode: 'auto',
  change: { kind: 'instruction', role: 'builder', text: 'Run lint' },
}
it('rejects addFix before storage and records protected refusals for either proposer', async () => {
  const db = getDb()
  await expect(
    proposeAdjustment(db, { ...input, change: { kind: 'addFix', command: 'edit' } }, actor),
  ).rejects.toThrow('addFix')
  expect(await db.select().from(overlayAdjustment)).toEqual([])
  for (const proposer of ['person', 'specialist'] as const) {
    const row = await proposeAdjustment(
      db,
      { ...input, change: { kind: 'removeCheck', target: 'test' } },
      { ...actor, proposer },
    )
    expect(row).toMatchObject({
      state: 'refused',
      reason: expect.stringMatching(/cannot be removed/),
      proposer,
    })
  }
})
it('serializes applications, preserves independent adjustments and isolates repositories', async () => {
  const db = getDb()
  const row = await proposeAdjustment(db, { ...input, mode: 'trial' }, actor)
  expect(row).toMatchObject({
    ...actor,
    why: input.why,
    evidence: input.evidence,
    state: 'proposed',
  })
  expect(await activeChanges(db, 'o/r')).toEqual([])
  const attempts = await Promise.allSettled(
    [1, 2].map(() => ownerDecision(db, 'o/r', row.id, 'apply')),
  )
  expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1)
  expect(await activeChanges(db, 'o/s')).toEqual([])
  await getPool().query("update overlay_adjustment set state='kept'")
  const next = await proposeAdjustment(
    db,
    { ...input, change: { kind: 'runLimitMinutes', value: 60 } },
    actor,
  )
  expect(next.state).toBe('applied')
  await ownerDecision(db, 'o/r', row.id, 'undo')
  expect(await activeChanges(db, 'O/R')).toEqual([next.change])
  expect((await loadRepoConfig(db, 'O/R')).runLimitMs).toBe(3600000)
})

it('refuses unproven commands, check name collisions and unknown skills without activating them', async () => {
  const db = getDb()
  for (const change of [
    { kind: 'addCheck', name: 'test', command: 'true' },
    { kind: 'addCheck', name: 'changeset', command: 'true' },
    { kind: 'addCheck', name: 'lint', command: 'unproven' },
    { kind: 'enableSkill', id: 'unknown', role: 'builder' },
  ]) {
    const row = await proposeAdjustment(db, { ...input, change }, actor)
    expect(row.state).toBe('refused')
    expect(row.reason).toBeTruthy()
  }
  expect(await activeChanges(db, 'o/r')).toEqual([])
})
