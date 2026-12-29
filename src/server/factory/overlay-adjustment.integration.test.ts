import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { AdjustmentProposer } from '../../shared/overlay'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { configurationRevision, overlayAdjustment, repository } from '../db/schema'
import { loadOverlay, overlaidInstructions } from './overlay'
import { applyAdjustment, proposeAdjustment, type Proposal } from './overlay-adjustment-store'

const owner: AdjustmentProposer = { kind: 'person', name: 'owner' }
const specialist: AdjustmentProposer = { kind: 'specialist', name: 'tester' }

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table overlay_adjustment, configuration_revision, repository restart identity cascade',
  )
})
afterAll(async () => {
  await getPool().query(
    'truncate table overlay_adjustment, configuration_revision, repository restart identity cascade',
  )
  await getStorageManager().dispose()
})

async function seed(fullName: string, overlay?: object): Promise<number> {
  const [repo] = await getDb()
    .insert(repository)
    .values({ fullName, enabled: true })
    .returning({ id: repository.id })
  if (overlay)
    await getDb()
      .insert(configurationRevision)
      .values({ repositoryId: repo.id, section: 'overlay', value: overlay, state: 'active' })
  return repo.id
}

const proposal = (over: Partial<Proposal>): Proposal => ({
  repository: 'paulo/app',
  proposedBy: specialist,
  change: { kind: 'add_instruction', role: 'builder', text: 'Name the test you added.' },
  reason: 'Three reviews asked for it.',
  evidence: { tasks: [12, 14], findings: [3] },
  mode: 'auto',
  ...over,
})

describe('an overlay adjustment', () => {
  it('a refused adjustment leaves the overlay unchanged and is stored with its reason', async () => {
    const id = await seed('paulo/app', { instructions: { builder: 'Run pnpm lint.' } })

    const result = await proposeAdjustment(
      getDb(),
      proposal({ proposedBy: owner, change: { kind: 'remove_check', check: 'lint' } }),
    )

    expect(result.state).toBe('refused')
    const [row] = await getDb()
      .select()
      .from(overlayAdjustment)
      .where(eq(overlayAdjustment.id, result.id))
    expect(row).toMatchObject({
      state: 'refused',
      refusal: 'check',
      refusalDetail: 'An adjustment may never remove or replace a check (lint).',
      revisionId: null,
    })
    expect(await loadOverlay(getDb(), id)).toEqual({ instructions: { builder: 'Run pnpm lint.' } })
    expect(await getDb().select().from(configurationRevision)).toHaveLength(1)
  })

  it('applying changes the overlay loadOverlay returns, with the row in the same transaction', async () => {
    const id = await seed('paulo/app', { instructions: { builder: 'Run pnpm lint.' } })

    const result = await proposeAdjustment(getDb(), proposal({}))

    expect(result.state).toBe('applied')
    const overlay = await loadOverlay(getDb(), id)
    expect(overlaidInstructions({}, overlay).builder).toBe(
      'Run pnpm lint.\n\nName the test you added.',
    )
    const [row] = await getDb()
      .select()
      .from(overlayAdjustment)
      .where(eq(overlayAdjustment.id, result.id))
    expect(row).toMatchObject({
      state: 'applied',
      revisionId: result.revisionId,
      proposedBy: specialist,
      evidence: { tasks: [12, 14], findings: [3] },
    })
    const states = await getDb()
      .select({ state: configurationRevision.state })
      .from(configurationRevision)
      .orderBy(configurationRevision.id)
    expect(states.map((s) => s.state)).toEqual(['previous', 'active'])
  })

  it("on the factory's own repository stays proposed until the owner applies it", async () => {
    const id = await seed('getloopscale/loopfactory')

    const result = await proposeAdjustment(
      getDb(),
      proposal({ repository: 'getloopscale/loopfactory' }),
    )
    expect(result.state).toBe('proposed')
    expect(await loadOverlay(getDb(), id)).toBeUndefined()

    await expect(applyAdjustment(getDb(), result.id, specialist)).rejects.toThrow(/only the owner/)
    expect(await loadOverlay(getDb(), id)).toBeUndefined()

    expect((await applyAdjustment(getDb(), result.id, owner)).state).toBe('applied')
    expect(await loadOverlay(getDb(), id)).toEqual({
      instructions: { builder: 'Name the test you added.' },
    })
    await expect(applyAdjustment(getDb(), result.id, owner)).rejects.toThrow(/not proposed/)
  })
})
