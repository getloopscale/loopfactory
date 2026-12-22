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
  acceptRequest: async (...args: unknown[]) => {
    calls.list.push(['accept', ...args])
    return { taskId: args[2] }
  },
  askForChanges: async (...args: unknown[]) => {
    calls.list.push(['changes', ...args])
    return { taskId: args[2], existing: false }
  },
  businessRound: async (_db: unknown, id: number) => (id === 1 ? { id, journeys: [] } : undefined),
}))

const { GET, POST } = await import('./requests')
const answer = await import('./requests/[task]/answer')
const priority = await import('./requests/[task]/priority')
const accept = await import('./requests/[task]/accept')
const changes = await import('./requests/[task]/changes')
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
    await run(GET, { ctx: { subject: ALICE } })
    const body = {
      submissionId: '00000000-0000-4000-8000-000000000001',
      repository: 'paulo/app',
      kind: 'bug',
      title: 't',
      description: 'd',
    }
    await run(POST, { ctx: { subject: ALICE }, body })
    expect(calls.list).toEqual([
      ['board', 'db', ALICE],
      ['create', 'deps', ALICE, body],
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

  it('lets a requester and a PM accept or ask for changes, with who asks, and nobody signed out (#1194)', async () => {
    for (const built of [accept.POST, changes.POST]) {
      expect(await allowed(built, ALICE)).toBe(true)
      expect(await allowed(built, PM)).toBe(true)
      expect(await allowed(built, null)).toBe(false)
    }
    await run(accept.POST, { ctx: { subject: ALICE }, params: { task: 3 } })
    await run(changes.POST, {
      ctx: { subject: PM },
      params: { task: 3 },
      body: { note: 'The header is missing' },
    })
    expect(calls.list).toEqual([
      ['accept', 'deps', ALICE, 3],
      ['changes', 'deps', PM, 3, 'The header is missing'],
    ])
  })
})
