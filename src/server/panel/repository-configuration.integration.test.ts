import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { FACTORY_REPOSITORY } from '../evals/cases'
import {
  candidate,
  evaluateConfiguration,
  finishCheck,
  measured,
} from '../evals/configuration-check'
import { activeConfiguration } from '../factory/role-instructions'
import { configurationView, saveConfiguration } from './repository-configuration'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query('truncate repository restart identity cascade')
  await getPool().query("insert into repository(full_name) values ('o/r'),($1)", [
    FACTORY_REPOSITORY,
  ])
})
afterAll(() => getStorageManager().dispose())
const enqueue = vi.fn(async (id: number) => id)
const save = (expected: number, text: string, repository = FACTORY_REPOSITORY) =>
  saveConfiguration(
    getDb(),
    { repository, section: 'instructions', expected, value: { builder: text } },
    enqueue,
  )
it('keeps a history, rejects stale and foreign restores, and restores defaults', async () => {
  const db = getDb()
  const a = await save(0, 'first', 'o/r')
  const b = await save(a.id, 'second', 'o/r')
  expect(await activeConfiguration(db, 'O/R', 'instructions')).toEqual({ builder: 'second' })
  await expect(save(a.id, 'stale', 'o/r')).rejects.toThrow(/changed/)
  await expect(
    saveConfiguration(
      db,
      { repository: FACTORY_REPOSITORY, section: 'instructions', expected: 0, restore: a.id },
      enqueue,
    ),
  ).rejects.toThrow(/Unknown revision/)
  const restore = (expected: number, id: number) =>
    saveConfiguration(
      db,
      { repository: 'o/r', section: 'instructions', expected, restore: id },
      enqueue,
    )
  const c = await restore(b.id, a.id)
  expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({ builder: 'first' })
  await restore(c.id, 0)
  expect(await activeConfiguration(db, 'o/r', 'instructions')).toEqual({})
  expect((await configurationView(db, 'instructions', 'o/r')).history.map((r) => r.state)).toEqual([
    'active',
    'previous',
    'previous',
    'previous',
  ])
})
it('requires both a measured pass and successful exit for the current proposal, including restores', async () => {
  const db = getDb()
  const active = () => activeConfiguration(db, FACTORY_REPOSITORY, 'instructions')
  const a = await save(0, 'first')
  expect(enqueue).toHaveBeenCalledWith(a.id)
  expect(await active()).toEqual({})
  const { digest } = await candidate(db, a.id)
  expect(
    await evaluateConfiguration(db, a.id, async (id, hash) => {
      expect(hash).toBe(digest)
      await measured(db, id, 'pass')
    }),
  ).toBe(true)
  const b = await save(a.id, 'unmeasured')
  expect(await evaluateConfiguration(db, b.id, async () => {})).toBe(false)
  const c = await save(b.id, 'failed')
  expect(
    await evaluateConfiguration(db, c.id, async (id) => {
      await measured(db, id, 'pass')
      throw Error('failed')
    }),
  ).toBe(false)
  const d = await save(c.id, 'stale')
  await measured(db, d.id, 'pass')
  const e = await saveConfiguration(
    db,
    { repository: FACTORY_REPOSITORY, section: 'instructions', restore: 0, expected: d.id },
    enqueue,
  )
  expect(e.state).toBe('pending')
  expect(await finishCheck(db, d.id, true)).toBe(false)
  expect(await active()).toEqual({ builder: 'first' })
  expect(
    (await configurationView(db, 'instructions', FACTORY_REPOSITORY)).history.map((r) => r.state),
  ).toEqual(['pending', 'superseded', 'failed', 'failed', 'active'])
})
it('rolls back the revision if enqueue fails for a configured fork', async () => {
  await expect(
    saveConfiguration(
      getDb(),
      { repository: 'o/r', section: 'instructions', expected: 0, value: {} },
      async () => {
        throw Error('queue down')
      },
      'o/r',
    ),
  ).rejects.toThrow('queue down')
  expect((await configurationView(getDb(), 'instructions', 'o/r')).history).toEqual([])
})

it('restores the whole trigger section independently of gated instructions', async () => {
  const db = getDb()
  const enqueue = vi.fn(async () => {})
  const base = { section: 'triggers' as const, repository: FACTORY_REPOSITORY }
  const value = { answer: { enabled: false }, issue_labeled: { enabled: true, label: 'ready' } }
  const first = await saveConfiguration(db, { ...base, value, expected: 0 }, enqueue)
  const second = await saveConfiguration(db, { ...base, expected: first.id, restore: 0 }, enqueue)
  await saveConfiguration(db, { ...base, expected: second.id, restore: first.id }, enqueue)
  expect(await activeConfiguration(db, FACTORY_REPOSITORY, 'triggers')).toEqual(value)
  expect(await activeConfiguration(db, 'o/r', 'triggers')).toEqual({})
  expect(enqueue).not.toHaveBeenCalled()
})
