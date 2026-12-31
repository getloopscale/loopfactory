import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const releaseSent = vi.fn(async (..._args: unknown[]) => {})
const db = { tag: 'db' }

vi.mock('../db', () => ({ getDb: () => db }))
vi.mock('./sent-store', () => ({ releaseSent }))
// The destination's gate (#1906) lives in Postgres: here it is always open.
vi.mock('./rate-limit-store', () => ({
  admitTrace: async () => ({ kind: 'go', probe: false }),
  closeGate: async () => new Date(),
  openGate: async () => {},
}))
vi.mock('./record', async (actual) => ({
  ...(await actual<typeof import('./record')>()),
  loadPass: async () => ({ run: {}, task: {}, events: [] }),
}))
vi.mock('./spans', () => ({ passToOtlp: () => ({ resourceSpans: [] }) }))

const { default: job } = await import('../jobs/export-trace')

const BASE = 'https://app.staging.getloopscale.com/v1/lens'

function answer(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
  )
}

beforeEach(() => {
  releaseSent.mockClear()
  process.env.FACTORY_TRACE_BASE_URL = BASE
  process.env.FACTORY_TRACE_TOKEN = 't'
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.FACTORY_TRACE_BASE_URL
  delete process.env.FACTORY_TRACE_TOKEN
})

describe('export-trace', () => {
  it('releases the claim of a partly rejected pass and fails', async () => {
    answer({ partialSuccess: { rejectedSpans: 2, errorMessage: 'two spans had no name' } })
    await expect(job.handler({ input: { runId: 7 } } as never)).rejects.toThrow(
      /rejected 2 span.*two spans had no name/,
    )
    expect(releaseSent).toHaveBeenCalledTimes(1)
    const [usedDb, destination, keys] = releaseSent.mock.calls[0]!
    expect(usedDb).toBe(db)
    expect(destination).toEqual(expect.any(String))
    expect(keys).toEqual(['trace-7'])
  })

  it('keeps the claim of an accepted pass', async () => {
    answer({})
    await job.handler({ input: { runId: 7 } } as never)
    answer({ partialSuccess: { rejectedSpans: 0 } })
    await job.handler({ input: { runId: 7 } } as never)
    expect(releaseSent).not.toHaveBeenCalled()
  })
})
