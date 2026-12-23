import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ list: [] as unknown[][] }))

vi.mock('../db', () => ({ getDb: () => 'db' }))
vi.mock('../panel/deps', async (original) => ({
  ...(await original<typeof import('../panel/deps')>()),
  businessDeps: () => 'deps',
}))
vi.mock('../panel/business-board', () => ({
  businessBoard: async (...args: unknown[]) => {
    calls.list.push(['board', ...args])
    return { cards: [] }
  },
  createRequest: async (...args: unknown[]) => {
    calls.list.push(['create', ...args])
    return { number: 100 }
  },
  answerRequest: async (...args: unknown[]) => {
    calls.list.push(['answer', ...args])
    const { ActionRefused } = await import('../panel/actions')
    throw new ActionRefused('there is no such request')
  },
  setPriority: async (...args: unknown[]) => {
    calls.list.push(['priority', ...args])
    return { priority: args[3] }
  },
  settleRequest: async (...args: unknown[]) => {
    calls.list.push(['settle', ...args])
    return { released: true }
  },
  businessRound: async (_db: unknown, id: number) => (id === 1 ? { id, journeys: [] } : undefined),
}))

vi.mock('../panel/business-review', () => ({
  reviewRequest: async (...args: unknown[]) => {
    calls.list.push(['review', ...args])
    const { ActionRefused } = await import('../panel/actions')
    throw new ActionRefused('this request is not live')
  },
}))
const review = await import('./requests/[task]/review')
const { GET, POST } = await import('./requests')
const answer = await import('./requests/[task]/answer')
const priority = await import('./requests/[task]/priority')
const round = await import('./requests/rounds/[id]')
const claims = await import('./requests/claims/[submission]')

const PM = { id: 'person:7', role: 'pm', person: 7 }
const ALICE = { id: 'person:1', role: 'requester', person: 1 }

type Built = { policy: RoutePolicy; handler: (input: unknown) => Promise<unknown> }
const allowed = async (built: unknown, subject: unknown) =>
  (
    await evaluateRoutePolicy((built as Built).policy, {
      subject,
      query: {},
      body: {},
      params: {},
    } as Parameters<typeof evaluateRoutePolicy>[1])
  ).allowed
const run = (built: unknown, input: Record<string, unknown>) =>
  (built as Built).handler({ params: {}, query: {}, body: {}, ...input })

beforeEach(() => {
  calls.list = []
})

describe('the business board routes', () => {
  it('give the board and its creation to a requester and a PM, with who asks', async () => {
    expect(await allowed(GET, ALICE)).toBe(true)
    expect(await allowed(POST, PM)).toBe(true)
    expect(await allowed(GET, null)).toBe(false)
    await run(GET, { ctx: { subject: ALICE }, query: { period: 90 } })
    const body = {
      submissionId: '00000000-0000-4000-8000-000000000001',
      repository: 'paulo/app',
      kind: 'bug',
      title: 't',
      description: 'd',
    }
    await run(POST, { ctx: { subject: ALICE }, body })
    expect(calls.list).toEqual([
      ['board', 'db', ALICE, expect.any(Number), 90, { olderLive: false }],
      ['create', 'deps', ALICE, body],
    ])
  })

  it('takes a period of the measures among the ones offered, 30 days when none is given', () => {
    const query = (
      GET as unknown as {
        query: { safeParse: (v: unknown) => { success: boolean; data?: unknown } }
      }
    ).query
    expect(query.safeParse({}).data).toEqual({ period: 30 })
    expect(query.safeParse({ period: '365' }).data).toEqual({ period: 365 })
    expect(query.safeParse({ period: '7' }).success).toBe(false)
    expect(query.safeParse({ period: 'all' }).success).toBe(false)
  })

  it('asks the board for the older live requests only with older=1', async () => {
    await run(GET, { ctx: { subject: PM }, query: { older: '1' } })
    await run(GET, { ctx: { subject: PM }, query: { older: '0' } })
    expect(calls.list).toEqual([
      ['board', 'db', PM, expect.any(Number), undefined, { olderLive: true }],
      ['board', 'db', PM, expect.any(Number), undefined, { olderLive: false }],
    ])
  })

  it('answers a refused answer with 409, not an error', async () => {
    expect(await allowed(answer.POST, ALICE)).toBe(true)
    const response = (await run(answer.POST, {
      ctx: { subject: ALICE },
      params: { task: 3 },
      body: { questionId: 4, text: 'yes' },
    })) as Response
    expect(response.status).toBe(409)
    expect(calls.list).toEqual([['answer', 'deps', ALICE, 3, 4, 'yes']])
  })

  it('lets only a PM change a priority or open a round, never a requester', async () => {
    expect(await allowed(priority.POST, ALICE)).toBe(false)
    expect(await allowed(priority.POST, PM)).toBe(true)
    expect(await allowed(round.GET, ALICE)).toBe(false)
    expect(await allowed(round.GET, PM)).toBe(true)
    expect(await run(round.GET, { params: { id: 1 } })).toEqual({ id: 1, journeys: [] })
    expect(((await run(round.GET, { params: { id: 2 } })) as Response).status).toBe(404)
  })

  it('lets the creator check an unconfirmed submission again', async () => {
    expect(await allowed(claims.POST, ALICE)).toBe(true)
    expect(await allowed(claims.POST, null)).toBe(false)
    const submission = '00000000-0000-4000-8000-000000000009'
    expect(await run(claims.POST, { ctx: { subject: ALICE }, params: { submission } })).toEqual({
      released: true,
    })
    expect(calls.list).toEqual([['settle', 'deps', ALICE, submission]])
  })
})

it('validates Live decisions and passes the authenticated reviewer to the action', async () => {
  for (const subject of [ALICE, PM]) expect(await allowed(review.POST, subject)).toBe(true)
  for (const subject of [null, { id: 'person:9', role: 'viewer' }])
    expect(await allowed(review.POST, subject)).toBe(false)
  const schema = (
    review.POST as unknown as { body: { safeParse: (v: unknown) => { success: boolean } } }
  ).body
  expect(schema.safeParse({ action: 'changes', note: ' ' }).success).toBe(false)
  expect(schema.safeParse({ action: 'accept' }).success).toBe(true)
  const body = { action: 'changes', note: 'Add dates' }
  expect(schema.safeParse(body).success).toBe(true)
  const response = (await run(review.POST, {
    ctx: { subject: ALICE },
    params: { task: 3 },
    body,
  })) as Response
  expect(response.status).toBe(409)
  expect(calls.list).toEqual([['review', 'deps', ALICE, 3, body]])
})
