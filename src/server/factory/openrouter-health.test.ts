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
  [128.85, 'blocked'],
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
  expect(
    assistantProviderItem(
      await readOpenRouter(settings, recorded({ key: { limit_remaining: 0.5 } })),
    ).say?.code,
  ).toBe('openrouter_limit')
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
    assistantProviderItem(await readOpenRouter({ FACTORY_CHAT_MODEL: 'anthropic/claude' }, request))
      .status,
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
