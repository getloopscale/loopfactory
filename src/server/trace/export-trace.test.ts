import { NonRetryableError } from 'loopzero/server/jobs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The `export-trace` job's handler, with the database, the gate's store and the queue replaced: what it does with a
// refusal for the rate limit (#1906). It lives here, not next to the job: `loopzero build` imports every file in
// `src/server/jobs/` as a job and fails on a test there (AGENTS.md, "`src/server/jobs/` holds only jobs").
const enqueue = vi.fn(async (..._args: unknown[]) => ({ jobId: 'next' }))
vi.mock('../factory/job-backend', () => ({ jobBackend: () => ({ enqueue }) }))
vi.mock('../db', () => ({ getDb: () => ({}) }))

const store = vi.hoisted(() => ({
  admitTrace: vi.fn(),
  closeGate: vi.fn(),
  openGate: vi.fn(),
}))
vi.mock('./rate-limit-store', () => store)
vi.mock('./truth-store', () => ({ truthPayloadOf: async () => ({ resourceSpans: [] }) }))

const BASE = 'https://app.getloopscale.com/v1/lens'
const input = {
  runId: 41,
  truth: { scorer: 'rework' as const, label: 'pass', at: '2026-12-30T09:00:00.000Z' },
}

async function run(attempt: number, given: Record<string, unknown> = input) {
  const { default: job } = await import('../jobs/export-trace')
  const parsed = job.inputSchema!.parse(given)
  return job.handler({
    input: parsed,
    inputs: [parsed],
    attempt,
    traceId: 't',
    jobId: 'j',
    signal: new AbortController().signal,
    extendLease: async () => {},
  } as never)
}

function answer(status: number, headers: Record<string, string> = {}) {
  const send = vi.fn(async () => new Response('{}', { status, headers }))
  vi.stubGlobal('fetch', send)
  return send
}

beforeEach(() => {
  vi.stubEnv('FACTORY_TRACE_BASE_URL', BASE)
  vi.stubEnv('FACTORY_TRACE_TOKEN', 't')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(Math, 'random').mockReturnValue(0)
  enqueue.mockClear()
  store.admitTrace.mockReset().mockResolvedValue({ kind: 'go', probe: false })
  store.closeGate
    .mockReset()
    .mockImplementation(
      async (_db, _d, waitMs: number, now: Date) => new Date(now.getTime() + waitMs),
    )
  store.openGate.mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('export-trace under the rate limit', () => {
  it('a 429 with Retry-After 30 waits about 30 s and keeps its attempt count', async () => {
    const send = answer(429, { 'retry-after': '30' })

    // Resolves: the queue counts no failed attempt.
    await expect(run(2)).resolves.toBeUndefined()

    expect(send).toHaveBeenCalledTimes(1)
    expect(store.closeGate).toHaveBeenCalledWith(
      expect.anything(),
      'app.getloopscale.com',
      30_000,
      expect.any(Date),
    )
    expect(enqueue).toHaveBeenCalledTimes(1)
    const [queued] = enqueue.mock.calls[0] as [Record<string, unknown>]
    expect(queued).toMatchObject({
      name: 'export-trace',
      // The first attempt failed before this one; the wait spends nothing more.
      input: { ...input, spent: 1 },
      delaySeconds: 30,
    })
    expect(queued.idempotencyKey).toMatch(/^trace-wait-41-/)
  })

  it('a 500 still spends an attempt', async () => {
    answer(500)

    await expect(run(1)).rejects.toThrow('the trace endpoint answered 500')

    expect(enqueue).not.toHaveBeenCalled()
    expect(store.closeGate).not.toHaveBeenCalled()
  })

  it('waits without sending while the gate holds', async () => {
    const send = answer(200)
    const until = new Date(Date.now() + 20_000)
    store.admitTrace.mockResolvedValue({ kind: 'wait', until })

    await run(1, { ...input, spent: 2 })

    expect(send).not.toHaveBeenCalled()
    const [queued] = enqueue.mock.calls[0] as [Record<string, unknown>]
    expect(queued).toMatchObject({ input: { ...input, spent: 2 } })
    expect(queued.delaySeconds).toBeGreaterThanOrEqual(19)
    expect(queued.delaySeconds).toBeLessThanOrEqual(21)
  })

  it('opens the gate when its probe is answered', async () => {
    answer(200)
    store.admitTrace.mockResolvedValue({ kind: 'go', probe: true })

    await run(1)

    expect(store.openGate).toHaveBeenCalledWith(expect.anything(), 'app.getloopscale.com')
  })

  it('attempts spent before a wait still count', async () => {
    answer(500)

    // Three failed attempts before the wait, and this is the second since: five in all.
    await expect(run(2, { ...input, spent: 3 })).rejects.toBeInstanceOf(NonRetryableError)
    // One attempt short of five, the queue still retries it.
    const error = await run(1, { ...input, spent: 3 }).catch((e: unknown) => e)
    expect(error).not.toBeInstanceOf(NonRetryableError)
  })
})
