import { relative } from 'node:path'

import { evaluateRoutePolicy, route, type RoutePolicy } from 'loopzero/server/define'
import { scanServerRoutes } from 'loopzero/server/scan'
import { describe, expect, it } from 'vitest'

import { chatPolicy, creatorScope, maySee, ownerOnly, ownerSession, roleOf, roles } from './policy'

const OWNER = { id: 'owner', role: 'owner' }
const PM = { id: 'person:7', role: 'pm', person: 7 }
const ALICE = { id: 'person:1', role: 'requester', person: 1 }
const BOB = { id: 'person:2', role: 'requester', person: 2 }
const VIEWER = { id: 'person:9', role: 'viewer', person: 9 }
type PersonRoleName = 'pm' | 'requester' | 'viewer'

const input = (subject: unknown) =>
  ({ subject, query: {}, body: {}, params: {} }) as Parameters<typeof evaluateRoutePolicy>[1]

describe('ownerOnly, which guards the artifact route', () => {
  it('refuses a request with no owner session', () => {
    expect(ownerOnly({ subject: undefined } as never)).toMatchObject({ allowed: false })
  })
  it('lets the owner through', () => {
    expect(ownerOnly({ subject: { id: 'owner' } } as never)).toBe(true)
  })
  it('refuses a person on the list, whatever their role', () => {
    expect(ownerOnly(input(PM))).toMatchObject({ allowed: false })
    expect(ownerOnly(input(ALICE))).toMatchObject({ allowed: false })
    expect(ownerOnly(input(VIEWER))).toMatchObject({ allowed: false })
  })
})

describe('a machine key (#1756)', () => {
  const machine = { id: 3, name: 'round', scope: 'release_check' }
  const inside = { id: 'owner', role: 'owner', actor: 'key:round', machine }
  const outside = {
    id: 'key:3',
    role: 'machine',
    actor: 'key:round',
    machine,
    refusal: 'the key round has the scope release_check and lacks the scope operator',
  }
  it('is the owner inside its scope, and refused naming the scope it lacks outside it', () => {
    expect(ownerOnly(input(inside))).toBe(true)
    expect(ownerOnly(input(outside))).toEqual({ allowed: false, reason: outside.refusal })
    expect(roles('pm')(input(outside))).toEqual({ allowed: false, reason: outside.refusal })
    expect(roleOf(outside as never)).toBeNull()
  })
  it('never manages keys: only the owner signed in with an account does', () => {
    expect(ownerSession(input(OWNER))).toBe(true)
    expect(ownerSession(input(inside))).toMatchObject({ allowed: false })
    expect(ownerSession(input(outside))).toEqual({ allowed: false, reason: outside.refusal })
    expect(ownerSession(input(PM))).toMatchObject({ allowed: false })
  })
})

describe('the chat (#1815)', () => {
  const key = (scope: string) => ({
    id: 'key:3',
    role: 'machine',
    actor: 'key:round',
    machine: { id: 3, name: 'round', scope },
  })
  it('admits the owner signed in, unchanged', () => {
    expect(chatPolicy(input(OWNER))).toBe(true)
  })
  it('admits a release_check key as itself, and no other scope or person', () => {
    expect(chatPolicy(input(key('release_check')))).toBe(true)
    expect(chatPolicy(input(key('operator')))).toMatchObject({ allowed: false })
    expect(chatPolicy(input(key('self_deploy_gate')))).toMatchObject({ allowed: false })
    expect(chatPolicy(input(PM))).toMatchObject({ allowed: false })
    expect(chatPolicy(input(undefined))).toMatchObject({ allowed: false })
  })
  it('refuses a release_check key outside its scope with the scope it lacks', () => {
    const outside = { ...key('release_check'), refusal: 'the key round lacks the scope operator' }
    expect(chatPolicy(input(outside))).toEqual({ allowed: false, reason: outside.refusal })
  })
})

/** The routes nobody signs in for: the probes, the webhooks, and the sign-in itself. */
const OPEN = new Set([
  'health.ts GET',
  'ready.ts GET',
  'webhooks/github.ts POST',
  'webhooks/linear.ts POST',
  'webhooks/looptrace.ts POST',
  'panel/me.ts GET',
  'panel/login.ts GET',
  'panel/login.ts POST',
  'panel/logout.ts POST',
  'panel/auth/[provider]/start.ts GET',
  'panel/auth/[provider]/callback.ts GET',
])

/**
 * The business board's routes (#1193), outside `/api/panel`: each admits the roles it names, and the owner. A viewer
 * (#1238) reads the board and nothing else.
 */
const BUSINESS: Record<string, PersonRoleName[]> = {
  'requests.ts GET': ['pm', 'requester', 'viewer'],
  'requests.ts POST': ['pm', 'requester'],
  'requests/plans/[id].ts GET': ['pm', 'requester'],
  'requests/plans/[id]/items.ts PUT': ['pm', 'requester'],
  'requests/plans/[id]/issues.ts POST': ['pm', 'requester'],
  'requests/plans/[id]/items/[itemId]/start.ts POST': ['pm', 'requester'],
  'requests/[task]/review.ts POST': ['pm', 'requester'],
  'requests/[task]/answer.ts POST': ['pm', 'requester'],
  'requests/claims/[submission].ts POST': ['pm', 'requester'],
  'requests/[task]/priority.ts POST': ['pm'],
  'requests/rounds/[id].ts GET': ['pm'],
}

describe('every route of the manifest', () => {
  it('refuses a pm, a requester and a viewer session everywhere but the open routes and the business board (#1192, #1193)', async () => {
    const routes = scanServerRoutes('src/server')
    expect(routes.length).toBeGreaterThan(50)
    const checked: string[] = []
    const opened: string[] = []
    const business: string[] = []
    for (const node of routes) {
      const file = relative('src/server/routes', node.filePath).replaceAll('\\', '/')
      const mod = (await import(/* @vite-ignore */ node.filePath)) as Record<
        string,
        { policy?: RoutePolicy }
      >
      for (const method of node.methods ?? []) {
        const name = `${file} ${method}`
        const policy = mod[method]?.policy
        if (OPEN.has(name)) {
          opened.push(name)
          continue
        }
        expect(policy, name).toBeTypeOf('function')
        const admitted = BUSINESS[name]
        if (admitted) {
          expect(name.startsWith('panel/'), name).toBe(false)
          for (const subject of [PM, ALICE, VIEWER]) {
            const decision = await evaluateRoutePolicy(policy as RoutePolicy, input(subject))
            expect(decision.allowed, `${name} as ${subject.role}`).toBe(
              admitted.includes(subject.role as PersonRoleName),
            )
          }
          expect(await evaluateRoutePolicy(policy as RoutePolicy, input(null)), name).toMatchObject(
            { allowed: false },
          )
          business.push(name)
        }
        for (const subject of admitted ? [] : [PM, ALICE, VIEWER]) {
          const decision = await evaluateRoutePolicy(policy as RoutePolicy, input(subject))
          expect(decision, `${name} as ${subject.role}`).toMatchObject({ allowed: false })
        }
        expect(await evaluateRoutePolicy(policy as RoutePolicy, input(OWNER)), name).toEqual({
          allowed: true,
        })
        checked.push(name)
      }
    }
    expect(checked).toEqual(
      expect.arrayContaining([
        'panel/setup.ts GET',
        'panel/repository-configuration.ts GET',
        'panel/repository-configuration.ts POST',
        'panel/tasks.ts GET',
        'panel/release-check/shots/[id].ts GET',
        'panel/people.ts GET',
        'panel/people.ts POST',
        'panel/people/[id].ts PATCH',
        'panel/people/[id].ts DELETE',
      ]),
    )
    expect(opened.sort()).toEqual([...OPEN].sort())
    expect(business.sort()).toEqual(Object.keys(BUSINESS).sort())
    const viewerReads = Object.entries(BUSINESS)
      .filter(([, admitted]) => admitted.includes('viewer'))
      .map(([name]) => name)
    expect(viewerReads).toEqual(['requests.ts GET'])
  }, 120_000)
})

describe('roles', () => {
  it('admits the owner and the roles a route names, and refuses the others', async () => {
    const pmOnly = roles('pm')
    expect(await evaluateRoutePolicy(pmOnly, input(OWNER))).toEqual({ allowed: true })
    expect(await evaluateRoutePolicy(pmOnly, input(PM))).toEqual({ allowed: true })
    expect(await evaluateRoutePolicy(pmOnly, input(ALICE))).toMatchObject({ allowed: false })
    expect(await evaluateRoutePolicy(pmOnly, input(VIEWER))).toMatchObject({ allowed: false })
    expect(roleOf(VIEWER)).toBe('viewer')
    expect(await evaluateRoutePolicy(pmOnly, input(null))).toMatchObject({ allowed: false })
  })

  it('never reads a role from a subject that is not a person', () => {
    expect(roleOf({ id: 'service:x', role: 'pm' })).toBeNull()
    expect(roleOf({ id: 'person:1', role: 'owner' })).toBeNull()
  })
})

describe('a route that admits requesters', () => {
  /** What the business board will hold: requests, each with the person who created it. */
  const REQUESTS = [
    { id: 1, title: 'from alice', creator: 1 },
    { id: 2, title: 'from bob', creator: 2 },
    { id: 3, title: 'alice again', creator: 1 },
  ]
  const requests = route()
    .policy(roles('requester', 'pm', 'viewer'))
    .handler(async ({ ctx }) => {
      const subject = (ctx as { subject?: { id: string } }).subject
      const scope = creatorScope(subject)
      return 'all' in scope
        ? REQUESTS
        : REQUESTS.filter((r) => 'creator' in scope && r.creator === scope.creator)
    })
    .build()
  type Handler = (ctx: unknown) => Promise<{ id: number }[]>
  const ask = async (subject: unknown) => {
    const decision = await evaluateRoutePolicy(requests.policy as RoutePolicy, input(subject))
    if (!decision.allowed) return decision
    return (requests as unknown as { handler: Handler })
      .handler({ ctx: { subject }, params: {}, query: {}, body: {} })
      .then((rows) => rows.map((r) => r.id))
  }

  it('shows each requester only the requests they created', async () => {
    expect(await ask(ALICE)).toEqual([1, 3])
    expect(await ask(BOB)).toEqual([2])
    expect(maySee(BOB, 1)).toBe(false)
    expect(maySee(ALICE, 1)).toBe(true)
  })

  it('shows a pm, a viewer and the owner every request, and nobody else any', async () => {
    expect(await ask(PM)).toEqual([1, 2, 3])
    expect(await ask(VIEWER)).toEqual([1, 2, 3])
    expect(maySee(VIEWER, 2)).toBe(true)
    expect(await ask(OWNER)).toEqual([1, 2, 3])
    expect(await ask(null)).toMatchObject({ allowed: false })
    expect(creatorScope(null)).toEqual({ none: true })
  })
})
