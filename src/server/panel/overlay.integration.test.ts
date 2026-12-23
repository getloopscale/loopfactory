import type { Proposal } from '../../shared/overlay'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { overlayAdjustment, repository } from '../db/schema'
import { changeOverlay, overlayRequest } from './overlay'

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
it('binds trial actions to the repository and rejects spoofed proposers', async () => {
  const db = getDb()
  const request = {
    action: 'propose',
    reason: proposal.reason,
    mode: 'trial',
    change: proposal.change,
    evidence: proposal.evidence,
  }
  expect(overlayRequest.safeParse({ ...request, proposer: 'specialist' }).success).toBe(false)
  const row = await changeOverlay(db, name, overlayRequest.parse(request))
  expect(row).toMatchObject({ state: 'proposed' })
  const read = async () => (await db.select().from(overlayAdjustment))[0]
  const project = async () => (await db.select().from(repository).orderBy(repository.id))[0]
  expect((await project()).overlay).toBeNull()
  expect(await read()).toMatchObject({
    repositoryId: (await project()).id,
    proposal: {
      proposer: 'person',
      mode: 'trial',
      reason: request.reason,
      evidence: request.evidence,
      change: request.change,
    },
    createdAt: expect.any(Date),
    appliedAt: null,
    endedAt: null,
  })
  await expect(changeOverlay(db, 'paulo/other', { action: 'apply', id: row.id })).rejects.toThrow(
    'Unknown adjustment',
  )
  await changeOverlay(db, name, { action: 'apply', id: row.id })
  expect((await project()).overlay?.instructions).toEqual(proposal.change.instructions)
  expect(await read()).toMatchObject({
    state: 'applied',
    appliedAt: expect.any(Date),
    endedAt: null,
  })
  await changeOverlay(db, name, { action: 'undo', id: row.id })
  expect((await project()).overlay).toBeNull()
  expect(await read()).toMatchObject({ state: 'undone', endedAt: expect.any(Date) })
})
