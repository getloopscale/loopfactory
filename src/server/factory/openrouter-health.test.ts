import { expect, it, vi } from 'vitest'

import { assistantProviderItem, readOf } from './doctor'
import { cachedOpenRouter, readOpenRouter } from './openrouter-health'

const env = {
  OPENROUTER_API_KEY: 'PRIVATE_SENTINEL',
  FACTORY_CHAT_MODEL: 'openrouter/example/chat',
  FACTORY_ASSIST_MODEL: 'openrouter/example/assist',
}
const responses = {
  credits: { total_credits: 130, total_usage: 128.85 },
  key: { limit_remaining: null },
  models: [{ id: 'example/chat' }, { id: 'example/assist' }],
}

function recorded(over: Record<string, unknown> = {}): typeof fetch {
  const data: Record<string, unknown> = { ...responses, ...over }
  return async (url, init) => {
    expect(init?.headers).toEqual({ Authorization: 'Bearer PRIVATE_SENTINEL' })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    const path = String(url).split('/').at(-1)!
    const result = data[path]
    if (result instanceof Error) throw result
    return result instanceof Response ? result : Response.json({ data: result })
  }
}

it.each([
  [128.85, 'warn'],
  [130, 'blocked'],
  [125, 'ok'],
  [124, 'ok'],
] as const)(
  'checks recorded usage of %s against the default minimum',
  async (total_usage, status) => {
    const facts = await readOpenRouter(
      env,
      recorded({ credits: { total_credits: 130, total_usage } }),
    )
    expect(assistantProviderItem(facts).status).toBe(status)
  },
)

it('checks the key allowance and owner minimum independently', async () => {
  const settings = { ...env, FACTORY_OPENROUTER_MIN_CREDITS_USD: '1' }
  expect(assistantProviderItem(await readOpenRouter(settings, recorded())).status).toBe('ok')
  const low = assistantProviderItem(
    await readOpenRouter(settings, recorded({ key: { limit_remaining: 0.5 } })),
  )
  expect(low).toMatchObject({ status: 'warn', say: { code: 'openrouter_limit' } })
  const spent = assistantProviderItem(
    await readOpenRouter(settings, recorded({ key: { limit_remaining: 0 } })),
  )
  expect(spent).toMatchObject({ status: 'blocked', say: { code: 'openrouter_limit' } })
})

it.each([
  ['credits', new Error('PRIVATE_SENTINEL')],
  ['credits', new Response('PRIVATE_SENTINEL', { status: 403 })],
  ['key', {}],
  ['models', []],
  ['models', new DOMException('PRIVATE_SENTINEL', 'TimeoutError')],
] as const)('reports an unread %s without its response', async (path, value) => {
  const item = assistantProviderItem(await readOpenRouter(env, recorded({ [path]: value })))
  expect(item.status).toBe('unknown')
  expect(item.cause).toContain('/api/v1/' + path)
  expect(JSON.stringify(item)).not.toContain('PRIVATE_SENTINEL')
})

it('identifies a missing guide model and ignores other providers', async () => {
  const facts = await readOpenRouter(
    {
      ...env,
      FACTORY_GUIDE_MODEL: 'openrouter/example/gone',
      FACTORY_ASSIST_MODEL: 'anthropic/claude',
    },
    recorded({ credits: { total_credits: 20, total_usage: 1 } }),
  )
  expect(assistantProviderItem(facts).say?.values.model).toBe('example/gone')
})

it('skips unused OpenRouter and reports a missing key when needed', async () => {
  const request = vi.fn()
  expect(
    assistantProviderItem(
      await readOpenRouter(
        { FACTORY_ASSIST_MODEL: 'anthropic/claude', FACTORY_CHAT_MODEL: 'anthropic/claude' },
        request,
      ),
    ).status,
  ).toBe('ok')
  expect(assistantProviderItem(await readOpenRouter({}, request)).status).toBe('unknown')
  expect(request).not.toHaveBeenCalled()
})

it('shares a read for one minute and refreshes after expiry', async () => {
  const read = vi.fn(async () => readOf(undefined))
  const get = cachedOpenRouter(read)
  vi.useFakeTimers()
  try {
    await Promise.all([get(), get()])
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60000)
    await get()
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  [10.2, 5.2, 5],
  [10.2, 10.19, 0.01],
  [0.0000003, 0.0000002, 0.0000001],
] as const)(
  'accepts decimal equality for %s purchased and %s used',
  async (total_credits, total_usage, minimum) => {
    const facts = await readOpenRouter(
      { ...env, FACTORY_OPENROUTER_MIN_CREDITS_USD: String(minimum) },
      recorded({ credits: { total_credits, total_usage }, key: { limit_remaining: minimum } }),
    )
    expect(assistantProviderItem(facts).status).toBe('ok')
  },
)

it.each([
  ['account', 5.201, null],
  ['key', 1, 4.999],
] as const)(
  'shows the actual sub-cent %s amount below the minimum',
  async (_, total_usage, limit_remaining) => {
    const facts = await readOpenRouter(
      env,
      recorded({
        credits: { total_credits: 10.2, total_usage },
        key: { limit_remaining },
      }),
    )
    const item = assistantProviderItem(facts)
    expect(item.status).toBe('warn')
    expect(item.cause).toContain('USD 4.999')
    expect(item.cause).toContain('USD 5 minimum')
  },
)

it.each([
  ['account', 9, null, 'Add credit'],
  ['key', 0, 1.25, 'Review the spending limit'],
  ['account and key', 9, 1.25, 'Add credit'],
] as const)(
  'reports a missing model alongside low %s credit in one item',
  async (_, total_usage, limit_remaining, repair) => {
    const facts = await readOpenRouter(
      env,
      recorded({
        credits: { total_credits: 10, total_usage },
        key: { limit_remaining },
        models: [{ id: 'example/chat' }],
      }),
    )
    const item = assistantProviderItem(facts)
    expect(item).toMatchObject({ id: 'assistant_provider', status: 'blocked' })
    expect(item.cause).toContain('example/assist')
    expect(item.cause).toContain('below the USD 5 minimum')
    expect(item.repair).toContain(repair)
    expect(item.repair).toContain('Choose an available model')
    if (limit_remaining !== null) {
      expect(item.cause).toContain('USD 1.25')
      expect(item.repair).toContain('Review the spending limit')
    }
  },
)

it.each(['credits', 'key', 'models'])(
  'keeps known problems when the %s read fails',
  async (path) => {
    const facts = await readOpenRouter(
      env,
      recorded({
        key: { limit_remaining: 0 },
        models: [{ id: 'example/chat' }],
        [path]: new Error('PRIVATE_SENTINEL'),
      }),
    )
    const item = assistantProviderItem(facts)
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('/api/v1/' + path)
    expect(item.cause.includes('example/assist')).toBe(path !== 'models')
    expect(item.repair.includes('Add credit')).toBe(path !== 'credits')
    expect(item.repair.includes('Review the spending limit')).toBe(path !== 'key')
    expect(JSON.stringify(item)).not.toContain('PRIVATE_SENTINEL')
  },
)
