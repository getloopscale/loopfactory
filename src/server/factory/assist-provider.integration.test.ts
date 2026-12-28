import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Provider } from 'loopzero-agents'
import { resolveProvider } from 'loopzero/server/agent'
import { createQueueClient, createOutbox } from 'loopzero/server/jobs'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createContext } from '../context'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { panelPerson, setting } from '../db/schema'
import { panelSessions } from '../panel/oauth'
import { changeAccount } from '../panel/provider-account'
import { inboxAlerts } from '../panel/queries'

import { codexCredentialFromEnv } from './harness-codex'
import { harnessRegistry } from './harness-registry'
import { jobBackend } from './job-backend'
import { pauseOnRefusal, readPause, PROVIDER_PAUSE_KEY } from './provider-pause-store'
import {
  providerKey,
  storedKey,
  saveKey,
  refreshModelKeys,
  withProviderKeys,
} from './provider-keys'
import { effectiveEnv } from './settings'
import {
  AUTH_REFUSALS_IN_FORCE,
  readRefusals,
  refusalKey,
  settingStore,
  watchedFetch,
  watchedProviders,
  clearProviderRefusal,
} from './assist-provider'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 8, minute))

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query('truncate table setting, loopzero_jobs')
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterAll(async () => {
  await getPool().query('truncate table setting, loopzero_jobs')
  await getStorageManager().dispose()
})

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
  vi.stubGlobal('fetch', async () => Response.json({ data: { label: 'factory', usage: 0 } }))
  try {
    const store = settingStore()
    await store.refused('openrouter', at(0), 'credit')
    await store.refused('anthropic', at(0), 'credit')
    const url = 'https://openrouter.ai/api/v1/chat/completions'
    const refusal = () => Response.json({ error: { type: 'billing_error' } }, { status: 402 })
    let release!: (response: Response) => void
    const pending = watchedFetch(
      'openrouter',
      store,
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )(url)
    expect(
      await changeAccount(
        'openrouter',
        'new-private-key',
        createQueueClient(jobBackend(), createOutbox()),
      ),
    ).toEqual({
      state: 'saved',
    })
    expect(providerKey('openrouter')).toBe('new-private-key')
    expect(process.env.OPENROUTER_API_KEY).toBe('new-private-key')
    release(refusal())
    await pending
    expect((await readRefusals(getDb())).map((r) => r.provider)).toEqual(['anthropic'])
    await watchedFetch('openrouter', store, async () => refusal())(url)
    expect((await readRefusals(getDb())).map((r) => r.provider)).toContain('openrouter')
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
  }
})

it.each(['anthropic', 'openrouter', 'openai', 'vercel'] as const)(
  'recovers %s after a failed commit following the credential rename',
  async (provider) => {
    const dir = mkdtempSync(join(tmpdir(), 'recover-'))
    vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
    vi.stubEnv('FACTORY_SANDBOX', 'vercel')
    vi.stubEnv('VERCEL_TEAM_ID', 'team')
    vi.stubEnv('VERCEL_PROJECT_ID', 'project')
    for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'])
      vi.stubEnv(name, 'old-key')
    const replies = {
      anthropic: { data: [], has_more: false },
      openrouter: { data: { label: 'factory', usage: 0 } },
      openai: { object: 'list', data: [] },
      vercel: { id: 'project', accountId: 'team' },
    }
    vi.stubGlobal('fetch', async () => Response.json(replies[provider]))
    const pool = getPool()
    const key = provider === 'vercel' ? PROVIDER_PAUSE_KEY : refusalKey(provider)
    const refuse = async () =>
      provider === 'vercel'
        ? pauseOnRefusal(getDb(), '403: team is blocked: credit_exhausted')
        : settingStore().refused(provider, new Date(), 'credit')
    const blocked = async () =>
      provider === 'vercel'
        ? !!(await readPause(getDb()))
        : (await readRefusals(getDb())).some((r) => r.provider === provider)
    try {
      await refuse()
      await pool.query(`create or replace function reject_recovery() returns trigger language plpgsql as $$
        begin raise exception 'forced failure at commit'; end $$;
      create constraint trigger reject_recovery after delete on setting deferrable initially deferred
        for each row when (old.key='${key}') execute function reject_recovery()`)
      const result = await changeAccount(
        provider,
        'new-private-key',
        createQueueClient(jobBackend(), createOutbox()),
      ).catch(() => ({ state: 'failed' }))
      const active = storedKey(provider)
      expect(active?.key).toBe('new-private-key')
      expect(result).toEqual({ state: 'saved' })
      expect(await blocked()).toBe(true)
      await pool.query('drop trigger reject_recovery on setting')
      await pool.query('update loopzero_jobs set available_at=now()')
      if (provider === 'openai') {
        // Another request stopping before rename must not supersede the published key's cleanup.
        await pool.query(`create trigger reject_recovery before delete on setting
        for each row when (old.key='${key}') execute function reject_recovery()`)
        await expect(
          changeAccount(provider, 'another-key', createQueueClient(jobBackend(), createOutbox())),
        ).rejects.toThrow()
        await pool.query('drop trigger reject_recovery on setting')
      }
      const [lease] = await jobBackend().dequeue({})
      expect(lease).toMatchObject({
        name: 'recover-provider-account',
        input: { provider, id: active?.id },
      })
      expect(JSON.stringify(lease.input)).not.toContain('new-private-key')
      const job = (await import('../jobs/recover-provider-account')).default
      const input = { provider, id: active!.id }
      const retry = () =>
        job.handler({
          input,
          inputs: [input],
          traceId: 'recovery',
          attempt: lease.attempts,
          signal: new AbortController().signal,
          jobId: 'test-job',
          extendLease: async () => {},
          queue: undefined as never,
        })
      await retry()
      expect(await blocked()).toBe(false)
      expect(storedKey(provider)).toEqual(active)
      await refuse()
      await retry()
      expect(await blocked()).toBe(true)
    } finally {
      await pool.query(
        'drop trigger if exists reject_recovery on setting; drop function if exists reject_recovery()',
      )
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      rmSync(dir, { recursive: true })
    }
  },
)

it('never activates a failed request later if it stopped before rename', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'before-rename-'))
  vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
  vi.stubEnv('OPENAI_API_KEY', 'previous')
  vi.stubGlobal('fetch', async () => Response.json({ object: 'list', data: [] }))
  const pool = getPool()
  try {
    await settingStore().refused('openai', new Date(), 'credit')
    await pool.query(`create or replace function reject_before() returns trigger language plpgsql as $$
        begin raise exception 'forced failure before rename'; end $$;
      create trigger reject_before before delete on setting for each row
       when (old.key='assist.provider_refusal.openai') execute function reject_before()`)
    const result = await changeAccount(
      'openai',
      'new-private-key',
      createQueueClient(jobBackend(), createOutbox()),
    ).catch(() => ({ state: 'failed' }))
    expect(result).toEqual({ state: 'failed' })
    expect(providerKey('openai')).toBe('previous')
    await pool.query('drop trigger reject_before on setting')
    const { rows } = await pool.query(
      "select input from loopzero_jobs where name='recover-provider-account'",
    )
    const job = (await import('../jobs/recover-provider-account')).default
    const input = rows[0].input
    await job.handler({
      input,
      inputs: [input],
      traceId: 'recovery',
      attempt: 1,
      signal: new AbortController().signal,
      jobId: 'test-job',
      extendLease: async () => {},
      queue: undefined as never,
    })
    expect(providerKey('openai')).toBe('previous')
    expect(await readRefusals(getDb())).toMatchObject([{ provider: 'openai' }])
  } finally {
    await pool.query(
      'drop trigger if exists reject_before on setting; drop function if exists reject_before()',
    )
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
  }
})

it.each(['requester', 'pm'] as const)(
  'refreshes the business assistant for a %s on each turn',
  async (role) => {
    const dir = mkdtempSync(join(tmpdir(), 'business-keys-'))
    const secret = 'business-test-session-credential-12345678'
    vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
    vi.stubEnv('FACTORY_PANEL_SECRET', secret)
    vi.stubEnv('OPENROUTER_API_KEY', undefined)
    const [person] = await getDb()
      .insert(panelPerson)
      .values({ provider: 'github', account: dir, label: role, role })
      .returning()
    try {
      const headers = new Headers()
      await panelSessions(secret).createSessionWeb?.(headers, {
        kind: 'member',
        person: person.id,
        role,
      })
      const cookie = headers.get('set-cookie')?.split(';')[0]
      for (const key of ['first-key', 'rotated-key']) {
        saveKey('openrouter', key)
        const ctx = await createContext({
          request: { url: '/api/agents/assist-business', headers: { cookie } } as never,
        })
        expect(ctx).toMatchObject({ subject: { role } })
        expect(resolveProvider('openrouter/openai/gpt-4.1-mini').apiKey).toBe(key)
      }
    } finally {
      await getDb().delete(panelPerson).where(eq(panelPerson.id, person.id))
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true })
    }
  },
)

it.each([
  [undefined, undefined, 'subscription'],
  ['api-key', undefined, 'api-key'],
  [undefined, 'original', 'api-key'],
  ['subscription', 'original', 'subscription'],
] as const)(
  'preserves Codex billing with preference %s and original key %s',
  async (preference, original, expected) => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-keys-'))
    vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
    vi.stubEnv('FACTORY_CODEX_HOME', dir)
    vi.stubEnv('FACTORY_CODEX_AUTH', preference)
    vi.stubEnv('OPENAI_API_KEY', original)
    vi.stubGlobal('fetch', async () => Response.json({ object: 'list', data: [] }))
    writeFileSync(join(dir, 'auth.json'), '{}')
    const initial = { ...process.env }
    try {
      // Publishing this key must not report failure after the rename because another file is unreadable.
      writeFileSync(join(dir, 'anthropic'), 'invalid')
      expect(
        await changeAccount(
          'openai',
          'assistant-key',
          createQueueClient(jobBackend(), createOutbox()),
        ),
      ).toEqual({ state: 'saved' })
      rmSync(join(dir, 'anthropic'))
      const check = (env: NodeJS.ProcessEnv, key: string) => {
        expect(env.OPENAI_API_KEY).toBe(key)
        expect(codexCredentialFromEnv(env)).toMatchObject(
          expected === 'subscription' ? { kind: expected } : { kind: expected, secret: key },
        )
      }
      check(process.env, 'assistant-key')
      check(withProviderKeys(initial), 'assistant-key')
      const worker = await effectiveEnv(getDb(), initial)
      check(worker, 'assistant-key')
      const codex = harnessRegistry(worker).codex()
      const command = codex.interactive?.('4ebe645d-68eb-4ae0-b666-e6911d9d6700')
      expect(command?.includes('OPENAI_API_KEY=')).toBe(expected === 'api-key')
      vi.stubEnv('OPENAI_API_KEY', original)
      vi.stubEnv('FACTORY_CODEX_AUTH', preference)
      saveKey('openai', 'rotated-key')
      refreshModelKeys()
      check(process.env, 'rotated-key')
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true })
    }
  },
)

it.each(['anthropic', 'openrouter'] as const)(
  'ignores later refusals and successes from an old %s turn after rotation',
  async (provider) => {
    const dir = mkdtempSync(join(tmpdir(), 'old-turn-'))
    vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
    vi.stubEnv('ANTHROPIC_API_KEY', 'old-key')
    vi.stubEnv('OPENROUTER_API_KEY', 'old-key')
    const other = provider === 'anthropic' ? 'openrouter' : 'anthropic'
    let refused = true
    const url = 'https://model.test/turn'
    vi.stubGlobal('fetch', async (input: string) => {
      if (input !== url)
        return Response.json(
          provider === 'anthropic'
            ? { data: [], has_more: false }
            : { data: { label: 'factory', usage: 0 } },
        )
      return refused
        ? Response.json({ error: { type: 'billing_error' } }, { status: 402 })
        : Response.json({})
    })
    try {
      const store = settingStore()
      await store.refused(other, at(0), 'credit')
      const plugin = watchedProviders(Provider.builtins(), store).find((p) => p.name === provider)
      if (plugin?.kind !== 'model-provider' || !plugin.profile.transform?.fetch)
        throw new Error('missing fetch')
      const turn = plugin.profile.transform.fetch
      const old = turn({ apiKey: 'old-key' })
      const providers = async () => (await readRefusals(getDb())).map((r) => r.provider).sort()
      await old(url)
      expect(await providers()).toEqual(['anthropic', 'openrouter'])
      expect(
        await changeAccount(provider, 'new-key', createQueueClient(jobBackend(), createOutbox())),
      ).toEqual({ state: 'saved' })
      expect(await providers()).toEqual([other])
      // Both a reused transport and one recreated with the old turn's resolved key.
      const recreated = turn({ apiKey: 'old-key' })
      const current = turn({ apiKey: 'new-key' })
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now() + 1000)
      for (const stale of [old, recreated]) {
        refused = true
        expect((await stale(url)).status).toBe(402)
        expect.soft(await providers()).toEqual([other])
        expect((await current(url)).status).toBe(402)
        expect(await providers()).toEqual(['anthropic', 'openrouter'])
        vi.setSystemTime(Date.now() + 1000)
        refused = false
        expect((await stale(url)).status).toBe(200)
        expect.soft(await providers()).toEqual(['anthropic', 'openrouter'])
        await current(url)
        expect(await providers()).toEqual([other])
      }
      expect(JSON.stringify((await getPool().query('select * from setting')).rows)).not.toMatch(
        /old-key|new-key/,
      )
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true })
    }
  },
)

it('preserves a replacement refusal recorded in the same millisecond as activation during recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'model-replay-'))
  vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
  try {
    saveKey('openrouter', 'replacement')
    const active = storedKey('openrouter')!
    await settingStore().refused('openrouter', new Date(active.setAt), 'credit')
    await getDb().transaction((tx) =>
      clearProviderRefusal(tx as unknown as ReturnType<typeof getDb>, 'openrouter', active.id),
    )
    expect(await readRefusals(getDb())).toMatchObject([{ provider: 'openrouter' }])
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
  }
})
