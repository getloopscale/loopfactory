import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { changeOverlay, overlayView, overlayAction } from './overlay'
beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await getPool().query(
    "truncate repository,setting restart identity cascade; insert into repository(full_name) values ('o/r'),('o/s')",
  )
})
afterAll(() => getStorageManager().dispose())
it('scopes owner actions and returns effective settings with history', async () => {
  const db = getDb()
  const submit = (input: unknown) => changeOverlay(db, overlayAction.parse(input), async () => {})
  const proposal = {
    repository: 'o/r',
    action: 'propose',
    mode: 'trial',
    why: 'quality',
    evidence: ['task 2'],
    change: { kind: 'instruction', role: 'builder', text: 'Use lint' },
  }
  expect(overlayAction.safeParse({ ...proposal, proposer: 'specialist' }).success).toBe(false)
  const { id } = await submit(proposal)
  await expect(submit({ repository: 'o/s', action: 'apply', id })).rejects.toThrow(
    /Unknown adjustment/,
  )
  await submit({ repository: 'o/r', action: 'apply', id })
  const view = await overlayView(db, 'o/r')
  expect(view.instructions.builder).toBe('Use lint')
  expect(view.history[0]).toMatchObject({ state: 'applied', identity: 'owner', why: proposal.why })
  await submit({ repository: 'o/r', action: 'undo', id })
  expect((await overlayView(db, 'o/r')).instructions).toEqual({})
})
