import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { overlayAdjustment } from '../db/schema'
import { measureOverlays, ownerDecision, proposeAdjustment } from './overlay-store'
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
    const row = await proposeAdjustment(db, { ...input, change }, actor, undefined, inherited)
    expect(row.state).toBe('refused')
    expect(row.reason).toBeTruthy()
  }
  expect(await activeChanges(db, 'o/r')).toEqual([])
})

const lint = { kind: 'addCheck', name: 'lint', command: 'npm run lint' }
async function proveLint() {
  await getPool().query("update repository set checks_proven_sha='abc', checks_proven=$1", [
    JSON.stringify([{ ...lint, status: 'passed' }]),
  ])
}
const inherited = {
  recipe: async () => ({ egress: [], checks: [{ name: 'lint', command: 'owner lint' }] }),
  checkout: async () => [
    {
      name: 'planner',
      id: 'checkout:o/r/planner',
      source: 'checkout:o/r',
      commit: 'abc',
      checkout: true,
      files: { 'SKILL.md': '---\nname: planner\ndescription: plan\n---\n' },
    },
  ],
}
it.each([lint, { kind: 'enableSkill', id: 'factory/planner', role: 'builder' }])(
  'refuses inherited collisions at proposal and owner application for $kind',
  async (change) => {
    const db = getDb()
    await proveLint()
    const result = await proposeAdjustment(db, { ...input, change }, actor, undefined, inherited)
    expect(result.state).toBe('refused')
    const trial = await proposeAdjustment(
      db,
      { ...input, change, mode: 'trial' },
      actor,
      undefined,
      { recipe: async () => undefined, checkout: async () => [] },
    )
    expect(trial.state).toBe('proposed')
    await ownerDecision(db, 'o/r', trial.id, 'apply', inherited)
    expect((await db.select().from(overlayAdjustment)).find((r) => r.id === trial.id)?.state).toBe(
      'refused',
    )
    expect(await activeChanges(db, 'o/r')).toEqual([])
  },
)
it('after undo skips trials and rechecks waiting auto proposals in order', async () => {
  const db = getDb()
  await proveLint()
  const first = await proposeAdjustment(db, input, actor)
  await proposeAdjustment(db, { ...input, mode: 'trial' }, actor)
  await proposeAdjustment(db, { ...input, change: lint }, actor, undefined, {
    recipe: async () => undefined,
    checkout: async () => [],
  })
  const next = await proposeAdjustment(
    db,
    { ...input, change: { kind: 'costLimitUsd', value: 2 } },
    actor,
  )
  expect(next.state).toBe('proposed')
  await ownerDecision(db, 'o/r', first.id, 'undo', inherited)
  expect(
    (await db.select().from(overlayAdjustment).orderBy(overlayAdjustment.id)).map((r) => r.state),
  ).toEqual(['undone', 'proposed', 'refused', 'applied'])
  expect(await activeChanges(db, 'o/r')).toEqual([next.change])
})

it.each(['test', 'npm-test'])(
  'protects the factory fallback %s on install-only repositories',
  async (name) => {
    const db = getDb()
    const change = { ...lint, name }
    await getPool().query(
      "update repository set checks_proven_sha='abc', checks_proven=$1, checks=$2",
      [
        JSON.stringify([{ ...change, status: 'passed' }]),
        JSON.stringify([{ name: name === 'test' ? 'install' : 'test', command: 'npm ci' }]),
      ],
    )
    expect((await proposeAdjustment(db, { ...input, change }, actor)).state).toBe('refused')
  },
)

it('never holds repository locks across inherited reads and rechecks the current owner settings', async () => {
  const db = getDb()
  await proveLint()
  const trial = await proposeAdjustment(
    db,
    { ...input, mode: 'trial', change: lint },
    actor,
    undefined,
    { ...inherited, recipe: async () => undefined },
  )
  await ownerDecision(db, 'o/r', trial.id, 'apply', {
    ...inherited,
    recipe: async () => {
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '300ms'`)
        await tx.execute(
          sql`update repository set checks='[{"name":"lint","command":"owner lint"}]' where full_name='o/r'`,
        )
      })
      return undefined
    },
  })
  expect((await db.select().from(overlayAdjustment))[0].state).toBe('refused')
})

it('keeps unreadable auto proposals pending without blocking eligible work or reversing undo', async () => {
  const db = getDb()
  await proveLint()
  const first = await proposeAdjustment(db, input, actor)
  const missing = await proposeAdjustment(db, { ...input, change: lint }, actor, undefined, {
    ...inherited,
    recipe: async () => undefined,
  })
  const next = await proposeAdjustment(
    db,
    { ...input, change: { kind: 'costLimitUsd', value: 3 } },
    actor,
  )
  await ownerDecision(db, 'o/r', first.id, 'undo', {
    ...inherited,
    recipe: async () => {
      throw new Error('offline')
    },
  })
  expect(await activeChanges(db, 'o/r')).toEqual([next.change])
  expect((await db.select().from(overlayAdjustment)).find((r) => r.id === missing.id)?.state).toBe(
    'proposed',
  )
  await ownerDecision(db, 'o/r', next.id, 'undo', {
    ...inherited,
    recipe: async () => {
      throw new Error('offline')
    },
  })
  await Promise.all(
    [1, 2].map(() => measureOverlays(db, { ...inherited, recipe: async () => undefined })),
  )
  expect(await activeChanges(db, 'o/r')).toEqual([missing.change])
})
