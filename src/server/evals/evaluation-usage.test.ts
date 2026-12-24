import { expect, it, vi } from 'vitest'
import { usage, cost } from './evaluation-usage'

it('reads only the provider counters through the host billing connection', async () => {
  const before = { agentUsd: 1, sandboxUsd: 2, sandboxLimitUsd: 5 }
  const request = vi.fn(async () => Response.json(before))
  expect(
    await usage(
      { EVALUATION_USAGE_URL: 'https://billing.example.org', EVALUATION_USAGE_TOKEN: 'host' },
      request,
    ),
  ).toEqual(before)
  expect(request).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ headers: { authorization: 'Bearer host' }, redirect: 'error' }),
  )
  expect(cost(before, { ...before, agentUsd: 3 })).toEqual({ agentUsd: 2, sandboxUsd: 0 })
  expect(() => cost(before, before)).toThrow('Incomplete')
  await expect(
    usage(
      { EVALUATION_USAGE_URL: 'https://billing.example.org', EVALUATION_USAGE_TOKEN: 'host' },
      async () => Response.json({ ...before, sandboxUsd: 5 }),
    ),
  ).rejects.toThrow('limit')
})

it('keeps the final provider counters on a spending limit refusal', async () => {
  const final = { agentUsd: 3, sandboxUsd: 5, sandboxLimitUsd: 5 }
  await expect(
    usage(
      { EVALUATION_USAGE_URL: 'https://billing.example.org', EVALUATION_USAGE_TOKEN: 'host' },
      async () => Response.json(final),
    ),
  ).rejects.toMatchObject({ counters: final })
})

it('cancels an in-flight billing request with the suite', async () => {
  const deadline = new AbortController()
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ agentUsd: 1, sandboxUsd: 0, sandboxLimitUsd: 5 }))
  await usage(
    { EVALUATION_USAGE_URL: 'https://billing.example.org', EVALUATION_USAGE_TOKEN: 'host' },
    request,
    deadline.signal,
  )
  deadline.abort()
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
})
