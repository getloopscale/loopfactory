import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({
  getSession: vi.fn(),
  eventsAfter: vi.fn(),
  listSessions: vi.fn(),
}))
vi.mock('../../code/store', () => store)
vi.mock('../../db', () => ({ getDb: () => ({}) }))

/** The task approve_task reads, and the approvals it records. */
const tasks = vi.hoisted(() => ({
  row: { id: 9, stage: 'done', headSha: 'bbbbbbb2222' } as Record<string, unknown>,
  inserted: [] as unknown[],
}))
vi.mock('../../panel/deps', () => {
  /** A query of any shape: every step returns the chain, and awaiting it gives `rows`. */
  const chain = (rows: () => unknown[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) =>
        key === 'then'
          ? (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
              Promise.resolve().then(rows).then(resolve, reject)
          : () => chain(rows),
    })
  return {
    actionDeps: () => ({
      db: {
        select: () => chain(() => [tasks.row]),
        insert: () => {
          tasks.inserted.push(tasks.row.headSha)
          return chain(() => [{ id: 3 }])
        },
      },
    }),
    workDeps: () => ({}),
  }
})

import { approveTool, CODE_EVENTS_PAGE, codeSessionTool, codeSessionsTool } from './guide'

/** The handler answers with the JSON the model reads. */
const run = async (t: unknown, input: unknown) =>
  JSON.parse(await (t as { handler: (i: unknown) => Promise<string> }).handler(input))

const at = new Date('2026-11-27T10:00:00Z')
const event = (seq: number, content = 'x') => ({
  sessionId: 's',
  seq,
  kind: 'agent',
  tool: null,
  content,
  at,
})

beforeEach(() => vi.resetAllMocks())

describe('the code session tools of the Code Mode guide', () => {
  it('lists the sessions without the sandbox or the agent session', async () => {
    store.listSessions.mockResolvedValue([
      {
        id: 's',
        title: 'T',
        repository: 'o/r',
        baseBranch: 'workspace',
        workBranch: 'code/1',
        harness: 'codex',
        mode: 'ask',
        state: 'idle',
        sandboxId: 'secret',
        agentSessionId: 'secret',
        createdAt: at,
        updatedAt: at,
      },
    ])
    const out = (await run(codeSessionsTool, {})) as { sessions: Record<string, unknown>[] }
    expect(out.sessions).toHaveLength(1)
    expect(out.sessions[0]).toMatchObject({ id: 's', mode: 'ask', pullRequestUrl: null })
    expect(JSON.stringify(out)).not.toContain('secret')
  })

  it('says a session is missing', async () => {
    store.getSession.mockResolvedValue(undefined)
    expect(await run(codeSessionTool, { id: 'nope', after: 0, limit: 10 })).toEqual({
      error: 'not_found',
      id: 'nope',
    })
    expect(store.eventsAfter).not.toHaveBeenCalled()
  })

  it('reads one page of events, says whether more follow and cuts long text', async () => {
    store.getSession.mockResolvedValue({
      id: 's',
      title: 'T',
      repository: 'o/r',
      state: 'idle',
      mode: 'plan',
      workBranch: 'code/1',
    })
    store.eventsAfter.mockResolvedValue([event(5, 'a'.repeat(5000)), event(6), event(7)])
    const out = (await run(codeSessionTool, { id: 's', after: 4, limit: 2 })) as {
      events: { seq: number; content: string; truncated: boolean }[]
      more: boolean
    }
    expect(store.eventsAfter).toHaveBeenCalledWith('s', 4, 3)
    expect(out.events.map((e) => e.seq)).toEqual([5, 6])
    expect(out.events[0]!.content).toHaveLength(2000)
    expect(out.events[0]!.truncated).toBe(true)
    expect(out.events[1]!.truncated).toBe(false)
    expect(out.more).toBe(true)
  })

  it('bounds the page', () => {
    expect(CODE_EVENTS_PAGE).toBe(100)
  })
})

describe('approve_task', () => {
  const approveWith = (input: unknown) =>
    (approveTool as unknown as { handler: (i: unknown) => Promise<string> }).handler(input)

  beforeEach(() => {
    tasks.inserted = []
  })

  it('refuses a head that moved since the commit the owner saw, naming both', async () => {
    await expect(approveWith({ id: 9, sha: 'aaaaaaa1111' })).rejects.toThrow(
      /aaaaaaa1111.*bbbbbbb2222/,
    )
    expect(tasks.inserted).toEqual([])
  })

  it('approves at the current head when sha matches or is left out', async () => {
    expect(await approveWith({ id: 9, sha: 'bbbbbbb2222' })).toBe(
      'Task 9 was approved at bbbbbbb2222.',
    )
    expect(await approveWith({ id: 9 })).toBe('Task 9 was approved at bbbbbbb2222.')
    expect(tasks.inserted).toEqual(['bbbbbbb2222', 'bbbbbbb2222'])
  })

  it('no longer says an approval merges nothing', () => {
    const text = JSON.stringify(approveTool)
    expect(text).not.toContain('does not merge')
    expect(text).toContain('integration branch')
    expect(text).toContain('releases nothing')
  })
})
