import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { describe, expect, it } from 'vitest'

import { policy } from './assist-business'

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
