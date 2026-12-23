import { describe, expect, it, vi } from 'vitest'
import * as providers from '../factory/sandbox-provider'
import type { IsolatedSandbox } from '../factory/sandbox'
import * as staging from './staging'
import * as configuration from './deps'
import { runGate, stagingGate, GATE_MS } from './gate'

const card = '<li><a href="/engineering?task=5">Build</a></li>'
const building = `<section aria-label="Building"><h2>Building</h2><ul>${card}</ul></section>`
const board = (queue: string) =>
  `<div data-engineering-board><section aria-label="To do"><h2>To do</h2>${queue}</section>${building}</div>`
const pages = {
  board: board('<p>Nothing here.</p>'),
  queue: board(`<ul>${card}</ul>`),
  task: '<div data-task-detail="5" data-layout="workbench"><h1>Build</h1></div>',
}
const checks = (broken = '') => ({
  deploy: vi.fn(async (_signal: AbortSignal) => {}),
  health: vi.fn(async (_signal: AbortSignal) => {}),
  login: vi.fn(async (_signal: AbortSignal) => 'cookie'),
  browse: vi.fn(
    async (
      _cookie: string,
      _signal: AbortSignal,
      check: (key: string, html: string) => Promise<void>,
    ) => {
      for (const [key, html] of Object.entries(pages))
        await check(key, key === broken ? 'login' : html)
    },
  ),
})
describe('short staging gate', () => {
  it.each([
    ['queue', board('')],
    ['queue', board('<p>Queue could not load.</p>')],
    ['queue', board('<ul></ul>')],
    ['board', `<nav>${card}</nav><div data-engineering-board></div>`],
    ['task', '<div data-layout="workbench"><h1>Settings</h1></div>'],
    ['task', pages.task.replace('"5"', '"6"')],
    ['task', '<h1>Settings</h1><div data-layout="workbench" data-task-detail="5"></div>'],
  ])('rejects unrelated markup for %s in %s', async (key, bad) => {
    const d = checks()
    d.browse.mockImplementationOnce(async (_, __, check) => {
      for (const [name, html] of Object.entries(pages)) await check(name, name === key ? bad : html)
    })
    expect((await runGate(d, async () => {})).ok).toBe(false)
  })
  it('requires all three journeys and rechecks the served commit', async () => {
    const deps = checks()
    const progress = vi.fn(async () => {})
    expect(await runGate(deps, progress)).toMatchObject({ ok: true })
    expect(deps.health).toHaveBeenCalledTimes(2)
    expect(progress).toHaveBeenCalledTimes(6)
  })
  it.each(['board', 'queue', 'task'])('rejects a broken %s', async (key) => {
    expect((await runGate(checks(key), async () => {})).ok).toBe(false)
  })
  it.each(['deploy', 'health', 'login', 'browse'] as const)(
    'fails closed at %s without leaking credentials',
    async (key) => {
      const deps = checks()
      deps[key].mockRejectedValueOnce(new Error('secret'))
      const result = await runGate(deps, async () => {})
      expect(result.ok).toBe(false)
      expect(result.reason).not.toContain('secret')
    },
  )
  it.each(['deploy', 'health', 'login', 'browse'] as const)(
    'cancels %s at the common deadline',
    async (key) => {
      vi.useFakeTimers()
      try {
        const deps = checks()
        deps[key].mockImplementationOnce(() => new Promise<never>(() => {}))
        const result = runGate(deps, async () => {})
        await vi.advanceTimersByTimeAsync(15 * 60000)
        expect(GATE_MS).toBe(15 * 60000)
        expect(await result).toMatchObject({
          ok: false,
          reason: expect.stringMatching(/timed out/),
        })
        expect(deps.deploy.mock.calls[0][0].aborted).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    },
  )
  it('refuses missing staging configuration', async () => {
    expect(stagingGate({ FACTORY_SANDBOX: 'docker' })).toBeUndefined()
  })
})

it('deploys the pinned tag and opens the task linked on the authenticated board in the isolated browser', async () => {
  const commit = 'b'.repeat(40)
  const stop = vi.fn(async () => {})
  const execute = vi.fn(async (command: string) => ({
    exitCode: 0,
    stderr: '',
    stdout: command.includes('full=1')
      ? pages.task
      : '<a href="/engineering?task=99">Recent</a>' + pages.board,
  }))
  const create = vi.fn(async () => ({ backend: { execute }, stop }) as unknown as IsolatedSandbox)
  try {
    vi.spyOn(configuration, 'gateTarget').mockReturnValue({
      access: { url: 'https://gate.example', token: 'owner-token' },
      env: {
        FACTORY_RELEASE_CHECK_STAGING_DIR: '/gate',
        FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'aifactory-gate.service',
      },
    })
    vi.spyOn(providers, 'sandboxProviderFromEnv').mockReturnValue({ name: 'test', create })
    const deploy = vi.spyOn(staging, 'deployStaging').mockResolvedValue(commit)
    const fetcher = vi.fn(async (url: URL) =>
      url.pathname === '/api/health'
        ? Response.json({ status: 'ok', commit })
        : new Response('', { headers: { 'set-cookie': 'panel=sealed; HttpOnly' } }),
    )
    vi.stubGlobal('fetch', fetcher)
    const gate = stagingGate({ FACTORY_SANDBOX: 'docker' })!
    const steps: string[] = []
    const result = await gate({ tag: 'v1', commit }, async (reason) => {
      steps.push(reason)
    })
    expect(steps).toEqual([
      'staging deployed and migrations verified',
      'staging serves the gated commit',
      'owner signed in',
      'the board lists a task',
      'the queue shows its list or empty state',
      'the selected task opens with its title and detail layout',
    ])
    expect(fetcher.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/api/health',
      '/api/panel/login',
      '/api/health',
    ])
    expect(result.ok).toBe(true)
    expect(deploy).toHaveBeenCalledWith(
      'v1',
      expect.anything(),
      process.cwd(),
      expect.any(Function),
      commit,
      undefined,
    )
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        image: 'browser',
        egress: [{ domain: 'gate.example', headers: { cookie: 'panel=sealed' } }],
      }),
    )
    const commands = execute.mock.calls.flat().join(' ')
    expect(commands).toContain('/engineering?task=5&full=1')
    expect(commands).not.toMatch(/owner-token|sealed/)
    expect(stop).toHaveBeenCalledOnce()
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
