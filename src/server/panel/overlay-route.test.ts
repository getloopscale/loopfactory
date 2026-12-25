import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { it, expect } from 'vitest'
import { POST } from '../routes/panel/overlay'
it('restricts overlay actions to the owner', async () => {
  for (const subject of [null, { id: 'owner' }]) {
    const result = await evaluateRoutePolicy(
      POST.policy as RoutePolicy<unknown, unknown, unknown>,
      { subject, query: {}, params: {}, body: {} },
    )
    expect(result.allowed).toBe(!!subject)
  }
})
