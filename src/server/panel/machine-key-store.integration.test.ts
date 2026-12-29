import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { machineKey } from '../db/schema'

import {
  activeKey,
  insertKey,
  keyByValue,
  listKeys,
  revokeKey,
  touchKey,
} from './machine-key-store'
import { hashKey, mintKey } from './machine-keys'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getDb().delete(machineKey)
})
afterAll(async () => {
  await getDb().delete(machineKey)
})

describe('the stored machine keys (#1756)', () => {
  it('holds no key value, only its hash', async () => {
    const { key, row } = mintKey(
      { name: 'round', scope: 'release_check', days: 30 },
      'owner:github:1',
    )
    await insertKey(getDb(), row)
    const rows = await getDb().select().from(machineKey)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.hash).toBe(hashKey(key))
    expect(JSON.stringify(rows)).not.toContain(key)
    expect(JSON.stringify(await listKeys(getDb()))).not.toContain(rows[0]!.hash)
  })

  it('finds an active key by its value, and no longer once revoked', async () => {
    const { key, row } = mintKey(
      { name: 'gate', scope: 'self_deploy_gate', days: 1 },
      'owner:github:1',
    )
    const view = await insertKey(getDb(), row)
    expect(await activeKey(getDb(), key)).toMatchObject({ id: view.id, scope: 'self_deploy_gate' })
    await touchKey(getDb(), view.id)
    expect((await keyByValue(getDb(), key))?.lastUsedAt).toBeInstanceOf(Date)
    expect(await revokeKey(getDb(), view.id, 'owner:github:1')).toBe(true)
    expect(await activeKey(getDb(), key)).toBeUndefined()
    expect((await listKeys(getDb()))[0]).toMatchObject({ state: 'revoked' })
    expect(await revokeKey(getDb(), view.id + 1000, 'owner:github:1')).toBe(false)
  })

  it('treats an expired key as not active', async () => {
    const { key, row } = mintKey({ name: 'old', scope: 'operator', days: 1 }, 'owner:github:1')
    await insertKey(getDb(), { ...row, expiresAt: new Date(Date.now() - 1000) })
    expect(await activeKey(getDb(), key)).toBeUndefined()
    expect((await listKeys(getDb()))[0]).toMatchObject({ state: 'expired' })
  })
})
