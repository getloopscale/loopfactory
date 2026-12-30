import { describe, expect, it } from 'vitest'

import { STUB_BASE, stubLoopTrace } from '../../test/looptrace-stub'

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
})
