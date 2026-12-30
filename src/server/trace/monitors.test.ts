import { describe, expect, it } from 'vitest'

import { STUB_BASE, stubLoopTrace } from '../../test/looptrace-stub'

import { TraceDeleteKeyMissing } from './contract'
import { looptraceMonitors, LoopTraceRefused, type MonitorRequest } from './monitors'

const KEY = {
  FACTORY_TRACE_TOKEN: 'loopscale_live_test',
  FACTORY_TRACE_DELETE_TOKEN: 'loopscale_live_delete',
}

const request = (evaluatorId: string): MonitorRequest => ({
  evaluatorId,
  operator: 'lt',
  threshold: 1,
  severity: 'critical',
  windowSize: 20,
  rateThreshold: 0.5,
  webhookUrl: 'http://127.0.0.1:3000/api/webhooks/looptrace',
  webhookSecret: 'whsec_' + Buffer.alloc(32, 1).toString('base64'),
})

describe('looptraceMonitors', () => {
  it('puts back the outcome evaluator by name, with the key, under the console prefix', async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })

    expect(await looptraceMonitors(STUB_BASE, KEY, stub.fetch).outcomeEvaluator()).toBe('ev_9')
    expect(stub.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /evaluators'])
    expect(stub.calls[0].authorization).toBe('Bearer loopscale_live_test')
    expect(stub.calls[0].body).toMatchObject({
      name: 'outcome',
      kind: 'rule',
      enabled: false,
      autoEnabled: false,
    })
  })

  it('creates the outcome evaluator when the workspace has none', async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_1', name: 'helpfulness' }] })
    const id = await looptraceMonitors(STUB_BASE, KEY, stub.fetch).outcomeEvaluator()

    expect(stub.evaluators.find((e) => e.id === id)?.name).toBe('outcome')
  })

  it('creates a monitor with its window and webhook and answers its id', async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const id = await looptraceMonitors(STUB_BASE, KEY, stub.fetch).createMonitor(request('ev_9'))

    expect(id).toBe('mon_1')
    expect(stub.monitors[0].request).toEqual(request('ev_9'))
    // A POST goes with the main key, never the delete key (#1925).
    expect(stub.calls.map((c) => c.authorization)).toEqual(['Bearer loopscale_live_test'])
  })

  it('throws, without the secret, when LoopTrace refuses', async () => {
    const stub = stubLoopTrace()
    const failure = await looptraceMonitors(STUB_BASE, KEY, stub.fetch)
      .createMonitor(request('ev_missing'))
      .catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(LoopTraceRefused)
    expect(String(failure)).toContain('404')
    expect(String(failure)).not.toContain('whsec_')
  })

  it('lists the monitors and deletes one, a monitor already gone counting as deleted', async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const client = looptraceMonitors(STUB_BASE, KEY, stub.fetch)
    const first = await client.createMonitor(request('ev_9'))
    const second = await client.createMonitor(request('ev_9'))

    expect(await client.listMonitors()).toEqual([first, second])
    await client.deleteMonitor(first)
    await client.deleteMonitor(first)

    expect(await client.listMonitors()).toEqual([second])
    expect(stub.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      `/monitors/${first}`,
      `/monitors/${first}`,
    ])
  })

  it('throws when LoopTrace refuses a delete, as it does for a key without observability:delete', async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const client = looptraceMonitors(STUB_BASE, KEY, stub.fetch)
    const id = await client.createMonitor(request('ev_9'))
    stub.refuse.push({ method: 'DELETE', path: /^\/monitors\//, status: 403 })

    const failure = await client.deleteMonitor(id).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(LoopTraceRefused)
    expect(String(failure)).toContain('403')
  })

  it('sends no delete without the delete key, and throws the error that names it (#1925)', async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const client = looptraceMonitors(
      STUB_BASE,
      { FACTORY_TRACE_TOKEN: KEY.FACTORY_TRACE_TOKEN },
      stub.fetch,
    )
    const id = await client.createMonitor(request('ev_9'))

    const failure = await client.deleteMonitor(id).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(TraceDeleteKeyMissing)
    expect(String(failure)).toContain('FACTORY_TRACE_DELETE_TOKEN')
    expect(stub.calls.filter((c) => c.method === 'DELETE')).toEqual([])
  })

  it("reads a monitor's breaching traces", async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const client = looptraceMonitors(STUB_BASE, KEY, stub.fetch)
    const id = await client.createMonitor(request('ev_9'))

    expect(await client.breaches(id)).toEqual([])
    stub.breaches.set(id, ['a', 'b'])
    expect(await client.breaches(id)).toEqual(['a', 'b'])
    expect(stub.calls.at(-1)?.path).toBe(`/monitors/${id}/breaches`)
  })

  it("reads a monitor's breach window over a number of seconds, as LoopTrace answers it", async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const urls: URL[] = []
    const client = looptraceMonitors(STUB_BASE, KEY, ((input, init) => {
      urls.push(new URL(String(input)))
      return stub.fetch(input, init)
    }) as typeof fetch)
    const id = await client.createMonitor(request('ev_9'))
    stub.breaches.set(id, ['a', 'b'])

    expect(await client.breachWindow(id, 3600)).toEqual({
      breachCount: 2,
      evaluatedCount: 2,
      hasData: true,
      guardExists: true,
      monitorExists: true,
      windowSeconds: 3600,
    })
    expect(urls.at(-1)?.pathname).toBe(`/v1/lens/monitors/${id}/breach-window`)
    expect(urls.at(-1)?.searchParams.get('window')).toBe('3600')
    await expect(client.breachWindow(id, 0)).rejects.toBeInstanceOf(RangeError)
    await expect(client.breachWindow(id, 1.5)).rejects.toBeInstanceOf(RangeError)
  })

  it('LoopTrace refuses a breach window without a window, and an answer of traces is not one', async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const id = await looptraceMonitors(STUB_BASE, KEY, stub.fetch).createMonitor(request('ev_9'))

    const bare = await stub.fetch(`${STUB_BASE}/monitors/${id}/breach-window`)
    expect(bare.status).toBe(400)
    expect(await bare.json()).toMatchObject({ code: 'INVALID_WINDOW' })

    const traces = looptraceMonitors(STUB_BASE, KEY, (async () =>
      Response.json({ traceIds: ['a'] })) as unknown as typeof fetch)
    await expect(traces.breachWindow(id, 60)).rejects.toBeInstanceOf(LoopTraceRefused)
    const mixed = looptraceMonitors(STUB_BASE, KEY, (async () =>
      Response.json({ traceIds: ['a'], breachCount: 1 })) as unknown as typeof fetch)
    await expect(mixed.breaches(id)).rejects.toBeInstanceOf(LoopTraceRefused)
  })

  it("reads a monitor's deliveries", async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const client = looptraceMonitors(STUB_BASE, KEY, stub.fetch)
    const id = await client.createMonitor(request('ev_9'))
    const failed = {
      id: 'msg_1',
      eventType: 'monitor.breached',
      status: 'failed' as const,
      attempts: 5,
      lastResponseStatus: 503,
      lastError: 'Service Unavailable',
      createdAt: '2026-12-28T12:00:00.000Z',
    }
    stub.deliveries.set(id, [failed])

    expect(await client.deliveries(id)).toEqual([failed])
    expect(stub.calls.at(-1)?.path).toBe(`/monitors/${id}/deliveries`)
  })
})
