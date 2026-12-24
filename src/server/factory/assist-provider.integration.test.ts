import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { changeAccount } from '../panel/provider-account'
import { providerKey } from './provider-keys'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { setting } from '../db/schema'
import { inboxAlerts } from '../panel/queries'

import { AUTH_REFUSALS_IN_FORCE, readRefusals, settingStore } from './assist-provider'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 8, minute))

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query('truncate table setting')
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterAll(() => getStorageManager().dispose())

describe('the refusals every process reads (#1137)', () => {
  it('keeps one per provider, and an answer clears only its own provider', async () => {
    const store = settingStore()
    // A key that only looks like one of the refusals is not read as one: `_` is no wildcard here.
    await getDb()
      .insert(setting)
      .values({
        key: 'assist.providerXrefusal',
        value: JSON.stringify({ provider: 'x', reason: 'credit', since: at(0).toISOString() }),
      })
    await store.refused('anthropic', at(0), 'credit', 'assist')
    await store.refused('openrouter', at(1), 'auth', 'scorer-efficiency')
    await store.refused('openrouter', at(2), 'auth', 'readiness-judge')
    // Below the threshold a refused key shows nowhere.
    expect((await readRefusals(getDb())).map((r) => r.provider)).toEqual(['anthropic'])
    expect(await inboxAlerts(getDb())).toEqual([])
    await store.refused('openrouter', at(5), 'auth', 'scorer-efficiency')

    expect(await readRefusals(getDb())).toEqual([
      {
        provider: 'anthropic',
        reason: 'credit',
        since: at(0).toISOString(),
        lastAt: at(0).toISOString(),
        assistants: ['assist'],
      },
      {
        provider: 'openrouter',
        reason: 'auth',
        since: at(1).toISOString(),
        lastAt: at(5).toISOString(),
        assistants: ['scorer-efficiency', 'readiness-judge'],
      },
    ])
    // Only the refused key reaches the inbox.
    expect((await inboxAlerts(getDb())).map((a) => a.provider)).toEqual(['openrouter'])

    await store.accepted('anthropic', at(10))
    expect((await readRefusals(getDb())).map((r) => r.provider)).toEqual(['openrouter'])

    // A call that started before the latest refusal does not clear it.
    await store.accepted('openrouter', at(3))
    expect((await readRefusals(getDb())).map((r) => r.provider)).toEqual(['openrouter'])
    await store.accepted('openrouter', at(6))
    expect(await readRefusals(getDb())).toEqual([])
    expect(await inboxAlerts(getDb())).toEqual([])
  })

  it('says what a provider refuses now when the reason changes, counting again from it', async () => {
    const store = settingStore()
    await store.refused('anthropic', at(0), 'credit', 'chat')
    for (let i = 1; i <= AUTH_REFUSALS_IN_FORCE; i++)
      await store.refused('anthropic', at(i), 'auth', 'chat')
    expect(await readRefusals(getDb())).toEqual([
      {
        provider: 'anthropic',
        reason: 'auth',
        since: at(1).toISOString(),
        lastAt: at(AUTH_REFUSALS_IN_FORCE).toISOString(),
        assistants: ['chat'],
      },
    ])
    expect((await inboxAlerts(getDb())).map((a) => a.provider)).toEqual(['anthropic'])

    await store.refused('anthropic', at(10), 'credit', 'chat')
    expect(await readRefusals(getDb())).toMatchObject([
      { provider: 'anthropic', reason: 'credit', since: at(10).toISOString() },
    ])
    expect(await inboxAlerts(getDb())).toEqual([])
  })
})

it('activates a verified model key and clears only its own refusal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'model-change-'))
  vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
  vi.stubEnv('OPENROUTER_API_KEY', 'previous')
  vi.stubGlobal('fetch', async () => Response.json({ data: {} }))
  try {
    const store = settingStore()
    await store.refused('openrouter', at(0), 'credit')
    await store.refused('anthropic', at(0), 'credit')
    expect(await changeAccount('openrouter', 'new-private-key', {} as never)).toEqual({
      state: 'saved',
    })
    expect(providerKey('openrouter')).toBe('new-private-key')
    expect(process.env.OPENROUTER_API_KEY).toBe('new-private-key')
    expect((await readRefusals(getDb())).map((r) => r.provider)).toEqual(['anthropic'])
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
  }
})
