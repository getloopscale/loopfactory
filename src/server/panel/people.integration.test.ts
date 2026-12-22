import { asc } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { panelPerson, panelPersonChange } from '../db/schema'

import {
  addPerson,
  changeRole,
  listPeople,
  personByAccount,
  personById,
  removePerson,
} from './people'
import { subjectOfSession } from './session'

const env = { FACTORY_OWNER_GITHUB_IDS: '10' }

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getDb().delete(panelPerson)
  await getDb().delete(panelPersonChange)
})
afterAll(async () => {
  await getDb().delete(panelPerson)
  await getDb().delete(panelPersonChange)
})

/** The actor a session records, as `context.ts` builds it for the request. */
const actorFor = async (via: string | undefined) =>
  (await subjectOfSession(via ? { owner: true, via } : { owner: true }, async () => null))
    ?.actor as string

const changes = () => getDb().select().from(panelPersonChange).orderBy(asc(panelPersonChange.id))

describe('the list of people (#1192)', () => {
  it('records every addition, role change and removal with who made it and when', async () => {
    const token = await actorFor('token')
    const github = await actorFor('github:10')
    const added = await addPerson(
      getDb(),
      { provider: 'github', account: '4242', label: 'ana', role: 'requester' },
      token,
      env,
    )
    expect(await personByAccount(getDb(), 'github', '4242')).toMatchObject({ role: 'requester' })
    await changeRole(getDb(), added.id, 'pm', github)
    await changeRole(getDb(), added.id, 'pm', github)
    expect(await personById(getDb(), added.id)).toMatchObject({ role: 'pm' })
    await removePerson(getDb(), added.id, await actorFor(undefined))
    expect(await personById(getDb(), added.id)).toBeNull()
    expect((await listPeople(getDb())).people).toEqual([])

    const rows = await changes()
    expect(rows.map((r) => [r.action, r.roleBefore, r.roleAfter, r.actor])).toEqual([
      ['add', null, 'requester', 'owner:token'],
      ['change', 'requester', 'pm', 'owner:github:10'],
      ['remove', 'pm', null, 'owner:legacy'],
    ])
    expect(rows.every((r) => r.personId === added.id && r.at instanceof Date)).toBe(true)
  })

  it('refuses the same account twice and records nothing for it', async () => {
    const person = {
      provider: 'google' as const,
      account: 'pm@example.com',
      label: 'pm@example.com',
    }
    await addPerson(getDb(), { ...person, role: 'pm' }, 'owner:token', env)
    await expect(
      addPerson(getDb(), { ...person, role: 'requester' }, 'owner:token', env),
    ).rejects.toMatchObject({ code: 'exists' })
    expect(await changes()).toHaveLength(1)
  })

  it('refuses a change to a person who is gone', async () => {
    await expect(changeRole(getDb(), 999_999, 'pm', 'owner:token')).rejects.toMatchObject({
      code: 'not_found',
    })
    await expect(removePerson(getDb(), 999_999, 'owner:token')).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(await changes()).toHaveLength(0)
  })
})
