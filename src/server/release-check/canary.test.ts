import { describe, expect, it } from 'vitest'

import { CANARY_LIMIT_MS, runCanary } from './canary'
import { PREREQUISITES, stagingPreflight } from './staging'

const access = { url: 'https://staging.example', token: 'owner-secret' }
const repository = 'o/test'
const task = { id: 8, repository, issueNumber: 42 }

function panel(
  stages: string[],
  options: {
    fail?: string
    jobRepository?: string
    boardRepository?: string
    detail?: Partial<typeof task>
  } = {},
) {
  let time = 0
  const calls: { path: string; init?: RequestInit }[] = []
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace('/api/panel/', '')
    calls.push({ path, init })
    if (path === options.fail) return new Response(access.token, { status: 503 })
    if (path === 'login')
      return new Response('', { headers: { 'set-cookie': 'panel=session; HttpOnly' } })
    if (path === 'jobs')
      return Response.json({
        repository: options.jobRepository ?? repository,
        number: 42,
        started: true,
      })
    if (path === 'tasks')
      return Response.json({
        tasks: [
          { ...task, id: 1, repository: 'o/other' },
          { ...task, id: 2, issueNumber: 41 },
          ...(time ? [{ ...task, repository: options.boardRepository ?? repository }] : []),
        ],
      })
    if (path === 'tasks/8')
      return Response.json({
        task: { ...task, ...options.detail },
        timeline: stages.map((stage) => ({ stage })),
      })
    throw new Error('unexpected route')
  }
  const now = () => time
  const sleep = async (ms: number) => void (time += ms)
  return {
    calls,
    now,
    run: (repo = repository) => runCanary(access, repo, 7, { fetcher, now, sleep }),
  }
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
  it.each([
    ['job', { jobRepository: 'O/test' }],
    ['board', { boardRepository: 'o/Test' }],
    ['detail', { detail: { repository: 'O/TEST' } }],
  ] as const)(
    'matches the same repository with different capitalization in the %s response',
    async (_, options) => {
      expect(await panel(['sandbox'], options).run()).toBeUndefined()
    },
  )

  it('passes preflight for the exact canary after it has advanced beyond sandbox', async () => {
    const p = panel(['intake', 'sandbox', 'build'], {
      jobRepository: 'O/TEST',
      boardRepository: 'o/TEST',
      detail: { repository: 'O/test' },
    })
    const result = await stagingPreflight(
      {
        served: async () => ({ commit: 'abc' }),
        setup: async () => ({
          report: {
            ready: true,
            items: PREREQUISITES.map((id) => ({
              id,
              label: id,
              status: 'ok' as const,
              detail: '',
            })),
          },
        }),
        repositories: async () => ({
          repositories: [{ fullName: 'o/Test', reachable: true, enabled: true }],
        }),
        testRepositories: ['O/Test'],
        canary: p.run,
      },
      { tag: 'v1', sha: 'abc' },
    )
    expect(result).toBeUndefined()
    expect(JSON.parse(String(p.calls[1].init?.body))).toMatchObject({
      repository: 'o/Test',
      start: true,
    })
    expect(p.calls.map((call) => call.path)).toEqual(['login', 'jobs', 'tasks', 'tasks', 'tasks/8'])
    expect(p.now()).toBeLessThanOrEqual(10 * 60_000)
  })

  it('rejects a job from another repository', async () => {
    const p = panel(['sandbox'], { jobRepository: 'o/other' })
    expect(await p.run()).toBe('Staging returned a job on a different repository.')
    expect(p.calls.map((call) => call.path)).toEqual(['login', 'jobs'])
  })

  it.each([{ id: 9 }, { issueNumber: 43 }, { repository: 'other/test' }])(
    'rejects sandbox evidence from a different task %j',
    async (detail) => {
      expect(await panel(['sandbox'], { detail }).run()).toBe('Staging returned a different task.')
    },
  )

  it('times out an intake-only task without creating another job', async () => {
    const p = panel(['intake'])
    expect(await p.run()).toContain('worker reach sandbox for o/test#42')
    expect(p.now()).toBe(CANARY_LIMIT_MS)
    expect(p.calls.filter((c) => c.path === 'jobs')).toHaveLength(1)
  })
  it.each(['login', 'jobs', 'tasks', 'tasks/8'])(
    'fails closed on a refused %s without leaking the response',
    async (path) => {
      const reason = await panel(['sandbox'], { fail: path }).run()
      expect(reason).toContain('could not complete')
      expect(reason).not.toContain(access.token)
    },
  )
})
