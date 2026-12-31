import { gunzipSync } from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { GET, tasksQuery } from '../routes/panel/tasks'

const queries = vi.hoisted(() => ({
  listTasks: vi.fn(),
  listCancelled: vi.fn(),
  listCockpitTasks: vi.fn(),
  listStoppedLines: vi.fn(),
}))

vi.mock('../db', () => ({ getDb: () => ({}) }))
vi.mock('./queries', () => ({
  listTasks: queries.listTasks,
  listCancelled: queries.listCancelled,
  listCockpitTasks: queries.listCockpitTasks,
}))
vi.mock('../line/incident', () => ({ listStoppedLines: queries.listStoppedLines }))

type Handler = (ctx: { query: unknown; request: Request }) => Promise<Response>
const handler = GET.handler as unknown as Handler

const call = (query: Record<string, string>, encoding?: string) =>
  handler({
    query: tasksQuery.parse(query),
    request: new Request('http://panel/api/panel/tasks', {
      headers: encoding ? { 'accept-encoding': encoding } : {},
    }),
  })

afterEach(() => vi.clearAllMocks())

describe('GET /api/panel/tasks', () => {
  it('with delivered it answers the cockpit list and the total', async () => {
    queries.listCockpitTasks.mockResolvedValue({ tasks: [{ id: 1 }], deliveredTotal: 592 })

    const answer = await call({ delivered: '6' })

    expect(queries.listCockpitTasks).toHaveBeenCalledWith(expect.anything(), 6)
    expect(queries.listTasks).not.toHaveBeenCalled()
    expect(await answer.json()).toEqual({ tasks: [{ id: 1 }], deliveredTotal: 592 })
  })

  it('without delivered it answers the full board', async () => {
    queries.listTasks.mockResolvedValue([{ id: 1 }, { id: 2 }])
    queries.listCancelled.mockResolvedValue([{ id: 3 }])
    queries.listStoppedLines.mockResolvedValue([])

    const answer = await call({})

    expect(queries.listCockpitTasks).not.toHaveBeenCalled()
    expect(await answer.json()).toEqual({
      tasks: [{ id: 1 }, { id: 2 }],
      cancelled: [{ id: 3 }],
      stoppedLines: [],
    })
  })

  it('compresses its answer for a client that accepts gzip', async () => {
    const tasks = Array.from({ length: 100 }, (_, id) => ({ id, title: `Issue ${id}` }))
    queries.listCockpitTasks.mockResolvedValue({ tasks, deliveredTotal: 3 })

    const answer = await call({ delivered: '6' }, 'gzip, deflate, br')

    expect(answer.headers.get('content-encoding')).toBe('gzip')
    const body = gunzipSync(Buffer.from(await answer.arrayBuffer())).toString()
    expect(JSON.parse(body)).toEqual({ tasks, deliveredTotal: 3 })
  })

  it('reads delivered from 0 to 50 only', () => {
    expect(tasksQuery.safeParse({ delivered: '-1' }).success).toBe(false)
    expect(tasksQuery.safeParse({ delivered: '51' }).success).toBe(false)
    expect(tasksQuery.safeParse({ delivered: 'x' }).success).toBe(false)
    expect(tasksQuery.parse({})).toEqual({})
  })
})
