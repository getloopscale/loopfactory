import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../db', () => ({ getDb: vi.fn() }))

import { GET, POST, actorOf } from './calibration'
import { GET as EVIDENCE } from './calibration/evidence'
import { PUT } from './calibration/labels'

const input = (subject: { id: string } | null) => ({ subject, query: {}, body: {}, params: {} })

type Schema = { safeParse: (v: unknown) => { success: boolean } }

describe.each([
  ['GET /api/panel/self-improvement/calibration', GET],
  ['POST /api/panel/self-improvement/calibration', POST],
  ['PUT /api/panel/self-improvement/calibration/labels', PUT],
  ['GET /api/panel/self-improvement/calibration/evidence', EVIDENCE],
])('%s (#1235)', (_name, handler) => {
  const policy = handler.policy as RoutePolicy<unknown, unknown, unknown>

  it('refuses a caller without the owner session and lets the owner in', async () => {
    expect(await evaluateRoutePolicy(policy, input(null))).toMatchObject({ allowed: false })
    expect(await evaluateRoutePolicy(policy, input({ id: 'person:3' }))).toMatchObject({
      allowed: false,
    })
    expect(await evaluateRoutePolicy(policy, input({ id: 'owner' }))).toEqual({ allowed: true })
  })
})

describe('what the calibration routes take (#1235)', () => {
  it('queues a run only for a scorer it knows', () => {
    const body = (POST as { body?: unknown }).body as Schema
    expect(body.safeParse({ scorer: 'efficiency' }).success).toBe(true)
    expect(body.safeParse({ scorer: 'taste' }).success).toBe(false)
  })

  it('takes a label for a pass, or null to take it out of the set', () => {
    const body = (PUT as { body?: unknown }).body as Schema
    expect(body.safeParse({ runId: 4, scorer: 'efficiency', label: 'efficient' }).success).toBe(
      true,
    )
    expect(body.safeParse({ runId: 4, scorer: 'efficiency', label: null }).success).toBe(true)
    expect(body.safeParse({ runId: 0, scorer: 'efficiency', label: 'x' }).success).toBe(false)
    expect(body.safeParse({ runId: 4, scorer: 'efficiency' }).success).toBe(false)
  })

  it('reads the evidence of a pass by its id and scorer', () => {
    const query = (EVIDENCE as { query?: unknown }).query as Schema
    expect(query.safeParse({ runId: '12', scorer: 'task_compliance' }).success).toBe(true)
    expect(query.safeParse({ runId: 'x', scorer: 'task_compliance' }).success).toBe(false)
  })

  it('records who acted from the session', () => {
    expect(actorOf({ subject: { id: 'owner' } })).toBe('owner')
    expect(actorOf({})).toBe('owner')
  })
})
