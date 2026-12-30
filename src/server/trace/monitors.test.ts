import { describe, expect, it } from 'vitest'

import { STUB_BASE, stubLoopTrace } from '../../test/looptrace-stub'

import { looptraceMonitors, LoopTraceRefused, type MonitorRequest } from './monitors'

const KEY = { authorization: 'Bearer loopscale_live_test' }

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
    expect(stub.calls[0].authorization).toBe(KEY.authorization)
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

  it("reads a monitor's breach window, at the top of the answer or under window", async () => {
    const stub = stubLoopTrace({ evaluators: [{ id: 'ev_9', name: 'outcome' }] })
    const client = looptraceMonitors(STUB_BASE, KEY, stub.fetch)
    const id = await client.createMonitor(request('ev_9'))
    stub.windows.set(id, {
      value: 0.6,
      windowSize: 20,
      evaluatedCount: 20,
      breachCount: 12,
      traceIds: ['a', 'b'],
    })

    expect(await client.breachWindow(id)).toEqual({
      value: 0.6,
      windowSize: 20,
      evaluatedCount: 20,
      breachCount: 12,
      traceIds: ['a', 'b'],
    })
    stub.windows.set(id, { monitorId: id, window: { traceIds: ['a'] } })
    expect(await client.breachWindow(id)).toEqual({
      value: null,
      windowSize: null,
      evaluatedCount: 1,
      breachCount: 1,
      traceIds: ['a'],
    })
    stub.windows.set(id, { traceIds: 'not a list' })
    await expect(client.breachWindow(id)).rejects.toBeInstanceOf(LoopTraceRefused)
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
