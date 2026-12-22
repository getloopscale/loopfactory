import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { describe, expect, it } from 'vitest'

import { assistantSystem, assistantTools } from '../factory/assistant'
import { ASSISTANT_KNOWLEDGE_NOTE } from '../knowledge/prompt'
import { ASSIST_BUSINESS_SPEC, policy } from './assist-business'

const ask = (subject: unknown) =>
  evaluateRoutePolicy(
    policy as RoutePolicy,
    {
      subject,
      query: {},
      body: {},
      params: {},
    } as Parameters<typeof evaluateRoutePolicy>[1],
  )

describe('the business assistant', () => {
  it('answers a requester, a PM and the owner, and nobody signed out', async () => {
    expect(await ask({ id: 'person:1', role: 'requester', person: 1 })).toEqual({ allowed: true })
    expect(await ask({ id: 'person:2', role: 'pm', person: 2 })).toEqual({ allowed: true })
    expect(await ask({ id: 'owner', role: 'owner' })).toEqual({ allowed: true })
    expect(await ask(undefined)).toMatchObject({ allowed: false })
    expect(await ask({ id: 'service:x', role: 'pm' })).toMatchObject({ allowed: false })
  })
})

describe('what the business assistant can reach', () => {
  it('has only propose: no knowledge base tool and no note about one', () => {
    expect(Object.keys(assistantTools(ASSIST_BUSINESS_SPEC))).toEqual(['propose'])
    expect(assistantSystem(ASSIST_BUSINESS_SPEC)).toBe(ASSIST_BUSINESS_SPEC.system)
    expect(assistantSystem(ASSIST_BUSINESS_SPEC)).not.toContain(ASSISTANT_KNOWLEDGE_NOTE)
  })
})
