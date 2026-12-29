import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { saveKey } from './provider-keys'
import { AgentRunner, Provider } from 'loopzero-agents'
import { resolveProvider } from 'loopzero/server/agent'
import { oneShotAssistant } from './assistant'
import { createContext } from '../context'
import { panelSessions } from '../panel/oauth'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ASSIST_PROVIDER_KEY,
  ASSISTANTS_KEPT,
  AUTH_REFUSALS_IN_FORCE,
  inForce,
  isCreditRefusal,
  nextRefusal,
  parseRefusal,
  readStored,
  refusalKey,
  refusalReason,
  watchedFetch,
  watchedProviders,
  type RefusalStore,
  type StoredRefusal,
} from './assist-provider'

const KEY = 'sk-ant-api03-SENTINEL-KEY'
const ACCOUNT = 'org-SENTINEL-ACCOUNT acme-billing@example.com'

/** Anthropic's answer to a call from an account with no credit, with account data in it. */
const creditBody = JSON.stringify({
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message: `Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits. (${ACCOUNT})`,
  },
})

const malformedBody = JSON.stringify({
  type: 'error',
  error: { type: 'invalid_request_error', message: `messages: field required (${ACCOUNT})` },
})

/** OpenRouter's answer to a key it refuses, as production got it (#1137). */
const authBody = JSON.stringify({ error: { message: 'User not found.', code: 401 } })

/** The store as `settingStore` keeps it: one refusal per provider, cleared only by an answer of that provider. */
function memoryStore() {
  const calls: {
    kind: 'refused' | 'accepted'
    provider: string
    at: Date
    reason?: string
    assistant?: string
  }[] = []
  const refusals = new Map<string, StoredRefusal & { at: Date }>()
  const store: RefusalStore = {
    async refused(provider, at, reason, assistant) {
      calls.push({ kind: 'refused', provider, at, reason, ...(assistant ? { assistant } : {}) })
      const next = nextRefusal(refusals.get(provider) ?? null, provider, reason, at, assistant)
      refusals.set(provider, { ...next, at })
    },
    async accepted(provider, startedAt) {
      calls.push({ kind: 'accepted', provider, at: startedAt })
      const had = refusals.get(provider)
      if (had && had.at < startedAt) refusals.delete(provider)
    },
  }
  return {
    store,
    calls,
    current: (provider = 'anthropic') => refusals.get(provider) ?? null,
  }
}

it('records an OpenRouter 402 immediately and clears it on the next successful turn', async () => {
  const { store, current } = memoryStore()
  let tick = 0
  const now = () => new Date(++tick)
  const body = JSON.stringify({
    error: { code: 402, message: "This request's maximum cost exceeds your available credits." },
  })
  for (const name of ['assist-business', 'chat']) {
    await watchedFetch('openrouter', store, answer(402, body), now, name)('u')
    expect(current('openrouter')?.reason).toBe('credit')
  }
  expect(current('openrouter')?.assistants).toEqual(['assist-business', 'chat'])
  await watchedFetch('openrouter', store, answer(200, '{}'), now)('u')
  expect(current('openrouter')).toBeNull()
})

const answer = (status: number, body: string) => async () => new Response(body, { status })

let logs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  logs = []
})
const captureLogs = () => {
  const keep = (...args: unknown[]) => void logs.push(args.map(String).join(' '))
  vi.spyOn(console, 'log').mockImplementation(keep)
  vi.spyOn(console, 'error').mockImplementation(keep)
}

describe('isCreditRefusal', () => {
  it('knows the refusal for credit, and a billing error', () => {
    expect(isCreditRefusal(400, creditBody)).toBe(true)
    expect(isCreditRefusal(402, JSON.stringify({ error: { type: 'billing_error' } }))).toBe(true)
  })

  it('does not take another 400, another status or an unreadable body for it', () => {
    expect(isCreditRefusal(400, malformedBody)).toBe(false)
    expect(isCreditRefusal(401, creditBody)).toBe(false)
    expect(isCreditRefusal(429, creditBody)).toBe(false)
    expect(isCreditRefusal(500, creditBody)).toBe(false)
    expect(isCreditRefusal(400, 'Your credit balance is too low')).toBe(false)
    expect(isCreditRefusal(400, 'null')).toBe(false)
    expect(isCreditRefusal(400, '')).toBe(false)
  })
})

describe('refusalReason', () => {
  it('reads a 401 as a refused key, whatever the body, and a refusal for credit as credit', () => {
    expect(refusalReason(401, authBody)).toBe('auth')
    expect(refusalReason(401, '')).toBe('auth')
    expect(refusalReason(401, '{"error":{"type":"authentication_error"}}')).toBe('auth')
    expect(refusalReason(400, creditBody)).toBe('credit')
  })

  it('reads nothing else as a refusal', () => {
    expect(refusalReason(403, authBody)).toBeNull()
    expect(refusalReason(400, malformedBody)).toBeNull()
    expect(refusalReason(429, authBody)).toBeNull()
    expect(refusalReason(500, 'boom')).toBeNull()
  })
})

describe('refusalKey', () => {
  it('keeps the key Anthropic always had, and gives every other provider its own', () => {
    expect(refusalKey('anthropic')).toBe(ASSIST_PROVIDER_KEY)
    expect(refusalKey('openrouter')).toBe(`${ASSIST_PROVIDER_KEY}.openrouter`)
    expect(refusalKey('openrouter').startsWith(ASSIST_PROVIDER_KEY)).toBe(true)
  })
})

describe('watchedFetch', () => {
  it('records a refusal for credit, and hands the response on untouched', async () => {
    captureLogs()
    const { store, calls } = memoryStore()
    const response = await watchedFetch(
      'anthropic',
      store,
      answer(400, creditBody),
    )('https://api.anthropic.com/v1/messages', { headers: { 'x-api-key': KEY } })

    expect(response.status).toBe(400)
    expect(await response.text()).toBe(creditBody)
    expect(calls.map((c) => [c.kind, c.provider, c.reason])).toEqual([
      ['refused', 'anthropic', 'credit'],
    ])
    expect(logs).toEqual([
      JSON.stringify({ event: 'assist_provider_refused', provider: 'anthropic', reason: 'credit' }),
    ])
  })

  it('records a refused key, keeping nothing of what the provider said', async () => {
    captureLogs()
    const { store, calls } = memoryStore()
    const response = await watchedFetch(
      'openrouter',
      store,
      answer(401, authBody),
    )('https://openrouter.ai/api/v1/chat/completions', {
      headers: { authorization: `Bearer ${KEY}` },
    })

    expect(response.status).toBe(401)
    expect(await response.text()).toBe(authBody)
    expect(calls.map((c) => [c.kind, c.provider, c.reason])).toEqual([
      ['refused', 'openrouter', 'auth'],
    ])
    expect(logs).toEqual([
      JSON.stringify({ event: 'assist_provider_refused', provider: 'openrouter', reason: 'auth' }),
    ])
    const everything = JSON.stringify({ logs, calls })
    expect(everything).not.toContain('SENTINEL')
    expect(everything).not.toContain('User not found')
  })

  it("never lets one provider's answer clear another's refusal", async () => {
    const { store, current } = memoryStore()
    let clock = 1_000
    const now = () => new Date(clock)
    await watchedFetch('openrouter', store, answer(401, authBody), now)('u')
    await watchedFetch('anthropic', store, answer(400, creditBody), now)('u')
    clock = 2_000
    await watchedFetch('anthropic', store, answer(200, '{}'), now)('u')

    expect(current('anthropic')).toBeNull()
    expect(current('openrouter')?.reason).toBe('auth')
    clock = 3_000
    await watchedFetch('openrouter', store, answer(200, '{}'), now)('u')
    expect(current('openrouter')).toBeNull()
  })

  it('never logs the key or the body, and a refusal keeps only its classification', async () => {
    captureLogs()
    const { store, calls } = memoryStore()
    const call = watchedFetch('anthropic', store, answer(400, creditBody))
    await call('https://api.anthropic.com/v1/messages', { headers: { 'x-api-key': KEY } })
    await call('https://api.anthropic.com/v1/messages', { headers: { 'x-api-key': KEY } })

    const everything = JSON.stringify({ logs, calls })
    expect(everything).not.toContain('SENTINEL')
    expect(everything).not.toContain('credit balance')
  })

  it('records nothing for another error, which stays as it was', async () => {
    captureLogs()
    const { store, calls } = memoryStore()
    for (const [status, body] of [
      [400, malformedBody],
      [403, authBody],
      [500, 'boom'],
    ] as const) {
      const response = await watchedFetch('anthropic', store, answer(status, body))('u')
      expect(response.status).toBe(status)
      expect(await response.text()).toBe(body)
    }
    expect(calls).toEqual([])
    expect(logs).toEqual([])
  })

  it('clears a refusal once the provider answers, but not one recorded after that call started', async () => {
    const { store, current } = memoryStore()
    let clock = 1_000
    const now = () => new Date(clock)

    await watchedFetch('anthropic', store, answer(400, creditBody), now)('u')
    expect(current()).not.toBeNull()

    // A call that started before a newer refusal answers after it: the newer refusal stays.
    let release: () => void = () => {}
    const slow = watchedFetch(
      'anthropic',
      store,
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(new Response('{}', { status: 200 }))
        }),
      now,
    )('u')
    clock = 2_000
    await watchedFetch('anthropic', store, answer(400, creditBody), now)('u')
    clock = 3_000
    release()
    await slow
    expect(current()?.since).toBe(new Date(1_000).toISOString())

    clock = 4_000
    await watchedFetch('anthropic', store, answer(200, '{}'), now)('u')
    expect(current()).toBeNull()
  })

  it('does not fail the call when the store does', async () => {
    captureLogs()
    const broken: RefusalStore = {
      refused: async () => {
        throw new Error(`database down ${KEY}`)
      },
      accepted: async () => {
        throw new Error('database down')
      },
    }
    expect((await watchedFetch('anthropic', broken, answer(400, creditBody))('u')).status).toBe(400)
    expect((await watchedFetch('anthropic', broken, answer(200, '{}'))('u')).status).toBe(200)
    expect(logs.join('\n')).not.toContain('SENTINEL')
  })
})

describe('watchedProviders', () => {
  it('wraps the fetch of the watched providers only, keeping their profile', async () => {
    const { store, calls } = memoryStore()
    const builtins = Provider.builtins()
    const watched = watchedProviders(builtins, store, 'scorer-efficiency')

    expect(watched.map((p) => p.name)).toEqual(builtins.map((p) => p.name))
    const openrouter = watched.find((p) => p.name === 'openrouter')
    if (openrouter?.kind !== 'model-provider') throw new Error('no openrouter provider')
    const anthropic = watched.find((p) => p.name === 'anthropic')
    if (anthropic?.kind !== 'model-provider') throw new Error('no anthropic provider')
    const original = builtins.find((p) => p.name === 'anthropic')
    if (original?.kind !== 'model-provider') throw new Error('no anthropic provider')
    expect({ ...anthropic.profile, transform: undefined }).toEqual({
      ...original.profile,
      transform: undefined,
    })
    for (const plugin of watched) {
      if (plugin.name !== 'anthropic' && plugin.name !== 'openrouter')
        expect(builtins).toContain(plugin)
    }

    vi.stubGlobal('fetch', answer(400, creditBody))
    try {
      const fetcher = anthropic.profile.transform?.fetch?.({ apiKey: KEY })
      await fetcher?.('https://api.anthropic.com/v1/messages')
    } finally {
      vi.unstubAllGlobals()
    }
    vi.stubGlobal('fetch', answer(401, authBody))
    try {
      const fetcher = openrouter.profile.transform?.fetch?.({ apiKey: KEY })
      await fetcher?.('https://openrouter.ai/api/v1/chat/completions')
    } finally {
      vi.unstubAllGlobals()
    }
    // Each call is recorded with the assistant the plugins were built for.
    expect(calls.map((c) => [c.kind, c.provider, c.reason, c.assistant])).toEqual([
      ['refused', 'anthropic', 'credit', 'scorer-efficiency'],
      ['refused', 'openrouter', 'auth', 'scorer-efficiency'],
    ])
  })
})

describe('nextRefusal (#1137)', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 8, minute))

  it('counts the same reason in a row, keeps when it started and names each assistant once', () => {
    let stored = nextRefusal(null, 'openrouter', 'auth', at(0), 'scorer-efficiency')
    stored = nextRefusal(stored, 'openrouter', 'auth', at(1), 'readiness-judge')
    stored = nextRefusal(stored, 'openrouter', 'auth', at(2), 'scorer-efficiency')
    stored = nextRefusal(stored, 'openrouter', 'auth', at(3))
    expect(stored).toEqual({
      provider: 'openrouter',
      reason: 'auth',
      since: at(0).toISOString(),
      count: 4,
      assistants: ['scorer-efficiency', 'readiness-judge'],
    })
  })

  it('starts over when the reason changes, either way', () => {
    const credit = nextRefusal(null, 'anthropic', 'credit', at(0), 'chat')
    const auth = nextRefusal(credit, 'anthropic', 'auth', at(5), 'assist')
    expect(auth).toEqual({
      provider: 'anthropic',
      reason: 'auth',
      since: at(5).toISOString(),
      count: 1,
      assistants: ['assist'],
    })
    const back = nextRefusal(
      nextRefusal(auth, 'anthropic', 'auth', at(6)),
      'anthropic',
      'credit',
      at(7),
    )
    expect(back).toMatchObject({ reason: 'credit', since: at(7).toISOString(), count: 1 })
    expect(back.assistants).toEqual([])
  })

  it('names at most ASSISTANTS_KEPT assistants, and still counts the rest', () => {
    let stored: StoredRefusal | null = null
    for (let i = 0; i < ASSISTANTS_KEPT + 5; i++)
      stored = nextRefusal(stored, 'openrouter', 'auth', at(i), `guide-${i}`)
    expect(stored?.assistants).toHaveLength(ASSISTANTS_KEPT)
    expect(stored?.count).toBe(ASSISTANTS_KEPT + 5)
  })
})

describe('a refused key counts only once it repeated (#1137)', () => {
  const at = new Date('2026-12-12T08:00:00.000Z')

  it('is in force from three refusals in a row, a refusal for credit at once', () => {
    expect(AUTH_REFUSALS_IN_FORCE).toBe(3)
    let stored: StoredRefusal | null = null
    for (let i = 1; i < AUTH_REFUSALS_IN_FORCE; i++) {
      stored = nextRefusal(stored, 'openrouter', 'auth', at, 'chat')
      expect(inForce(stored), String(i)).toBe(false)
      expect(parseRefusal(JSON.stringify(stored), at), String(i)).toBeNull()
    }
    stored = nextRefusal(stored, 'openrouter', 'auth', at, 'chat')
    expect(inForce(stored)).toBe(true)
    expect(parseRefusal(JSON.stringify(stored), at)).toEqual({
      provider: 'openrouter',
      reason: 'auth',
      since: at.toISOString(),
      lastAt: at.toISOString(),
      assistants: ['chat'],
    })
    expect(inForce(nextRefusal(null, 'anthropic', 'credit', at))).toBe(true)
  })

  it('is cleared by an answer in between, so a transient 401 never counts', async () => {
    const { store, current } = memoryStore()
    let clock = 1_000
    const now = () => new Date(clock++)
    const refuse = watchedFetch('openrouter', store, answer(401, authBody), now)
    for (let i = 1; i < AUTH_REFUSALS_IN_FORCE; i++) await refuse('u')
    await watchedFetch('openrouter', store, answer(200, '{}'), now)('u')
    expect(current('openrouter')).toBeNull()
    for (let i = 1; i < AUTH_REFUSALS_IN_FORCE; i++) await refuse('u')
    const pending = current('openrouter')
    expect(pending?.count).toBe(AUTH_REFUSALS_IN_FORCE - 1)
    expect(pending && inForce(pending)).toBe(false)
    await refuse('u')
    const refused = current('openrouter')
    expect(refused && inForce(refused)).toBe(true)
  })
})

describe('readStored', () => {
  it('reads a row written before the count and the names as one refusal naming nobody', () => {
    const value = JSON.stringify({
      provider: 'anthropic',
      reason: 'credit',
      since: '2026-11-28T10:00:00.000Z',
    })
    expect(readStored(value)).toEqual({
      provider: 'anthropic',
      reason: 'credit',
      since: '2026-11-28T10:00:00.000Z',
      count: 1,
      assistants: [],
    })
    expect(
      readStored(
        JSON.stringify({
          provider: 'openrouter',
          reason: 'auth',
          since: 'x',
          count: -2,
          assistants: ['chat', 3],
        }),
      ),
    ).toMatchObject({ count: 1, assistants: ['chat'] })
    expect(readStored('null')).toBeNull()
  })
})

describe('parseRefusal', () => {
  it('reads a stored refusal and refuses anything else', () => {
    const value = JSON.stringify({
      provider: 'anthropic',
      reason: 'credit',
      since: '2026-11-28T10:00:00.000Z',
    })
    expect(parseRefusal(value, new Date('2026-11-28T10:40:00.000Z'))).toEqual({
      provider: 'anthropic',
      reason: 'credit',
      since: '2026-11-28T10:00:00.000Z',
      lastAt: '2026-11-28T10:40:00.000Z',
      assistants: [],
    })
    expect(
      parseRefusal(
        JSON.stringify({
          provider: 'openrouter',
          reason: 'auth',
          since: '2026-12-12T08:00:00.000Z',
          count: AUTH_REFUSALS_IN_FORCE,
          assistants: ['readiness-judge'],
        }),
        undefined,
      ),
    ).toEqual({
      provider: 'openrouter',
      reason: 'auth',
      since: '2026-12-12T08:00:00.000Z',
      lastAt: '2026-12-12T08:00:00.000Z',
      assistants: ['readiness-judge'],
    })
    expect(parseRefusal(undefined, undefined)).toBeNull()
    expect(parseRefusal('not json', undefined)).toBeNull()
    expect(
      parseRefusal(JSON.stringify({ provider: 'anthropic', reason: 'other' }), undefined),
    ).toBeNull()
    expect(
      parseRefusal(JSON.stringify({ provider: 'anthropic', reason: 'credit' }), undefined),
    ).toBeNull()
  })
})

it('resolves current credentials for the next owner turn and a previously built judge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-keys-'))
  const secret = 's'.repeat(40)
  vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
  vi.stubEnv('FACTORY_PANEL_SECRET', secret)
  vi.stubEnv('OPENROUTER_API_KEY', undefined)
  const model = 'openrouter/openai/gpt-4.1-mini'
  try {
    const headers = new Headers()
    await panelSessions(secret).createSessionWeb?.(headers, {
      kind: 'owner',
      via: 'github:6766298',
    })
    const cookie = headers.get('set-cookie')?.split(';')[0]
    const run = vi
      .spyOn(AgentRunner.prototype, 'run')
      .mockResolvedValue({ response: 'done', cost: 0 } as never)
    const judge = oneShotAssistant(
      'judge',
      model,
      { system: 'judge', knowledge: false, tools: {}, asks: {} },
      1,
    )
    for (const key of ['first-key', 'replacement-key']) {
      saveKey('openrouter', key)
      await createContext({ request: { url: '/api/agents/chat', headers: { cookie } } as never })
      expect(resolveProvider(model).apiKey).toBe(key)
      process.env.OPENROUTER_API_KEY = 'stale'
      await judge('check')
      expect(run).toHaveBeenLastCalledWith('check', expect.objectContaining({ apiKey: key }))
    }
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
  }
})
