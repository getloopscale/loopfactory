import { describe, expect, it } from 'vitest'

import { CANARY_LIMIT_MS, runCanary } from './canary'

const access = { url: 'https://staging.example', token: 'owner-secret' }
const repository = 'o/test'
const task = { id: 8, repository, issueNumber: 42 }

function panel(stages: string[], fail?: string) {
  let time = 0
  const calls: { path: string; init?: RequestInit }[] = []
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace('/api/panel/', '')
    calls.push({ path, init })
    if (path === fail) return new Response(access.token, { status: 503 })
    if (path === 'login')
      return new Response('', { headers: { 'set-cookie': 'panel=session; HttpOnly' } })
    if (path === 'jobs') return Response.json({ repository, number: 42, started: true })
    if (path === 'tasks')
      return Response.json({
        tasks: [
          { ...task, id: 1, repository: 'o/other' },
          { ...task, id: 2, issueNumber: 41 },
          ...(time ? [task] : []),
        ],
      })
    if (path === 'tasks/8')
      return Response.json({ task, timeline: stages.map((stage) => ({ stage })) })
    throw new Error('unexpected route')
  }
  const now = () => time
  const sleep = async (ms: number) => void (time += ms)
  return { calls, now, run: () => runCanary(access, repository, 7, { fetcher, now, sleep }) }
}

describe('staging canary', () => {
  it('starts one authenticated job and finds its sandbox event even after it moved on', async () => {
    const p = panel(['intake', 'sandbox', 'build'])
    expect(await p.run()).toBeUndefined()
    expect(p.calls.map((c) => c.path)).toEqual(['login', 'jobs', 'tasks', 'tasks', 'tasks/8'])
    expect(p.calls[1].init).toMatchObject({
      method: 'POST',
      headers: { cookie: 'panel=session', 'x-loopzero-action': '1' },
    })
    expect(JSON.parse(String(p.calls[1].init?.body))).toMatchObject({ repository, start: true })
  })
  it('times out an intake-only task without creating another job', async () => {
    const p = panel(['intake'])
    expect(await p.run()).toContain('worker reach sandbox for o/test#42')
    expect(p.now()).toBe(CANARY_LIMIT_MS)
    expect(p.calls.filter((c) => c.path === 'jobs')).toHaveLength(1)
  })
  it.each(['login', 'jobs', 'tasks', 'tasks/8'])(
    'fails closed on a refused %s without leaking the response',
    async (path) => {
      const reason = await panel(['sandbox'], path).run()
      expect(reason).toContain('could not complete')
      expect(reason).not.toContain(access.token)
    },
  )
})
