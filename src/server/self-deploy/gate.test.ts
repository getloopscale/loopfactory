import { it, expect, vi, afterEach } from 'vitest'
import { machineSubject } from '../panel/machine-key-auth'
import { mintKey } from '../panel/machine-keys'
import { runGate, GATE_MS, gateSettings, GATE_KEY_MISSING } from './gate'

const version = { tag: 'v1.0.0', commit: 'b'.repeat(40) }
const KEY = 'lfk_' + 'g'.repeat(43)
const access = { url: 'https://staging.example', key: KEY }
const task = { id: 7, title: 'test', stage: 'intake', queue: { position: 1 } }
function setup() {
  const responses = [
    Response.json({ commit: version.commit }),
    Response.json({ tasks: [task] }),
    Response.json({ task }),
    Response.json({ tasks: [task] }),
    Response.json({ commit: version.commit }),
  ]
  const fetcher = vi.fn<typeof fetch>(async () => responses.shift()!)
  const prune = vi.fn(async () => {})
  const deploy = vi.fn(async () => ({ commit: version.commit, prune }))
  return {
    responses,
    prune,
    fetcher,
    deploy,
    run: () => runGate(version, access, { fetch: fetcher, deploy }),
  }
}
afterEach(() => {
  vi.useRealTimers()
})
it('prunes the gate checkout after the replacement passes health', async () => {
  const { run, fetcher, prune } = setup()
  await run()
  expect(prune).toHaveBeenCalledOnce()
  expect(prune.mock.invocationCallOrder[0]).toBeGreaterThan(fetcher.mock.invocationCallOrder[0])
})

it('retains gate assets when the replacement never serves the commit', async () => {
  vi.useFakeTimers()
  const { run, fetcher, prune } = setup()
  fetcher.mockImplementation(async () => Response.json({ commit: null }))
  const failed = expect(run()).rejects.toThrow('staging serves')
  await vi.advanceTimersByTimeAsync(125_000)
  await failed
  expect(prune).not.toHaveBeenCalled()
})

it('opens a listed task with its key as a bearer, reads the queue and checks the build again, with no sign-in', async () => {
  const { run, fetcher } = setup()
  await run()
  expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/api/health',
    '/api/panel/tasks',
    '/api/panel/tasks/7',
    '/api/panel/tasks',
    '/api/health',
  ])
  expect(fetcher.mock.calls[1][1]?.headers).toEqual({ authorization: `Bearer ${KEY}` })
})
it('passes a release against a staging panel that admits only a self_deploy_gate key (#1756)', async () => {
  const minted = mintKey({ name: 'gate', scope: 'self_deploy_gate', days: 30 }, 'owner:github:1')
  const stored = { ...minted.row, id: 1, createdAt: new Date(), revokedAt: null, lastUsedAt: null }
  const lookup = { find: async () => stored, touch: async () => {} }
  const deploy = vi.fn(async () => ({ commit: version.commit, prune: async () => {} }))
  // Staging answers each panel read only when its own check of the key lets the request in.
  const staging = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/health') return Response.json({ commit: version.commit })
    const subject = await machineSubject(
      { url: url.pathname, method: 'GET', headers: init?.headers as Record<string, string> },
      lookup,
      new Date(),
      () => {},
    )
    if (subject?.id !== 'owner') return new Response(null, { status: 403 })
    return url.pathname === '/api/panel/tasks'
      ? Response.json({ tasks: [task] })
      : Response.json({ task })
  })
  await runGate(version, { url: access.url, key: minted.key }, { fetch: staging, deploy })
  expect(staging).toHaveBeenCalledTimes(5)
})
it.each([
  [1, 'board'],
  [2, 'task'],
  [3, 'queue'],
  [4, 'staging'],
] as const)('rejects a bad response at step %i (%s)', async (index, reason) => {
  const { run, responses } = setup()
  responses[index] = Response.json({
    tasks: [{ ...task, queue: null, id: 0 }],
    task: { ...task, id: 1 },
  })
  await expect(run()).rejects.toThrow(reason)
})
it.each([401, 403])(
  'names the variable whose key staging refuses (%i), and never the key',
  async (status) => {
    const { run, responses } = setup()
    responses[1] = new Response(KEY, { status })
    const error = await run().catch((e: Error) => e)
    expect((error as Error).message).toContain(
      `board answered ${status}: staging refused FACTORY_SELF_DEPLOY_STAGING_KEY`,
    )
    expect((error as Error).message).not.toContain(KEY)
  },
)
it('stops before reading the panel when migrations fail', async () => {
  const { deploy, fetcher, run } = setup()
  deploy.mockRejectedValue(new Error('migrations failed'))
  await expect(run()).rejects.toThrow('migrations failed')
  expect(fetcher).not.toHaveBeenCalled()
})
it('rejects a late final health response even before the deadline timer runs', async () => {
  vi.useFakeTimers()
  const { responses, deploy } = setup()
  const pending = runGate(version, access, {
    deploy,
    fetch: async () => {
      if (responses.length === 1) vi.setSystemTime(Date.now() + GATE_MS)
      return responses.shift()!
    },
  })
  await expect(pending).rejects.toThrow('15 minutes')
})
it.each(['deployment', 'health', 'board', 'task', 'queue', 'final health'])(
  'aborts a hung %s within the same 15 minutes',
  async (step) => {
    vi.useFakeTimers()
    const { responses } = setup()
    let signal: AbortSignal | undefined
    const hang = () => new Promise<never>(() => {})
    let index = 0
    const pending = runGate(version, access, {
      deploy: async (_, s) => {
        signal = s
        return step === 'deployment' ? hang() : { commit: version.commit, prune: async () => {} }
      },
      fetch: async () =>
        ['health', 'board', 'task', 'queue', 'final health'][index++] === step
          ? hang()
          : responses.shift()!,
    })
    const failed = expect(pending).rejects.toThrow('15 minutes')
    await vi.advanceTimersByTimeAsync(GATE_MS)
    await failed
    expect(signal?.aborted).toBe(true)
  },
)

it('uses the existing staging instance when long checks are off and isolates simultaneous rounds', () => {
  const env = {
    FACTORY_RELEASE_CHECK_STAGING_DIR: '/round',
    FACTORY_RELEASE_CHECK_STAGING_URL: access.url,
    FACTORY_RELEASE_CHECK_STAGING_KEY: 'lfk_round',
    FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'round.service',
    FACTORY_SELF_DEPLOY_STAGING_KEY: KEY,
  }
  expect(gateSettings({ ...env, FACTORY_RELEASE_CHECK_MODE: 'off' }).url).toBe(access.url)
  expect(() => gateSettings({ ...env, FACTORY_RELEASE_CHECK_MODE: 'auto' })).toThrow(
    'separate gate instance',
  )
  const gate = gateSettings({
    ...env,
    FACTORY_RELEASE_CHECK_STAGING_DIR: undefined,
    FACTORY_SELF_DEPLOY_STAGING_DIR: '/gate',
    FACTORY_SELF_DEPLOY_STAGING_URL: 'https://gate.example',
    FACTORY_SELF_DEPLOY_STAGING_SERVICE: 'gate.service',
  })
  expect(gate.url).toBe('https://gate.example')
  expect(gate.staging.FACTORY_RELEASE_CHECK_STAGING_DIR).toBe('/gate')
})

it('refuses with a clear reason when its key is missing, and never takes the release check key for it (#1756)', () => {
  const env = {
    FACTORY_RELEASE_CHECK_MODE: 'off',
    FACTORY_RELEASE_CHECK_STAGING_DIR: '/round',
    FACTORY_RELEASE_CHECK_STAGING_URL: access.url,
    FACTORY_RELEASE_CHECK_STAGING_KEY: 'lfk_round',
    FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'round.service',
  }
  expect(() => gateSettings(env)).toThrow(GATE_KEY_MISSING)
  expect(() => gateSettings({ ...env, FACTORY_SELF_DEPLOY_STAGING_TOKEN: 'owner' })).toThrow(
    'FACTORY_SELF_DEPLOY_STAGING_KEY',
  )
  expect(gateSettings({ ...env, FACTORY_SELF_DEPLOY_STAGING_KEY: KEY }).key).toBe(KEY)
})
