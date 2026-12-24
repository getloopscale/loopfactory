import { it, expect, vi, afterEach } from 'vitest'
import { runGate, GATE_MS, gateSettings } from './gate'

const version = { tag: 'v1.0.0', commit: 'b'.repeat(40) }
const access = { url: 'https://staging.example', token: 'owner' }
const task = { id: 7, title: 'test', stage: 'intake', queue: { position: 1 } }
function setup() {
  const responses = [
    Response.json({ commit: version.commit }),
    new Response('', { headers: { 'set-cookie': 'session=sealed' } }),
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

it('authenticates, opens a listed task, reads the queue and checks the build again', async () => {
  const { run, fetcher } = setup()
  await run()
  expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/api/health',
    '/api/panel/login',
    '/api/panel/tasks',
    '/api/panel/tasks/7',
    '/api/panel/tasks',
    '/api/health',
  ])
  expect(fetcher.mock.calls[2][1]?.headers).toEqual({ cookie: 'session=sealed' })
})
it.each([
  [1, 'sign-in'],
  [2, 'board'],
  [3, 'task'],
  [4, 'queue'],
  [5, 'staging'],
] as const)('rejects a bad response at step %i (%s)', async (index, reason) => {
  const { run, responses } = setup()
  responses[index] =
    index === 1
      ? new Response(null, { status: 401 })
      : Response.json({ tasks: [{ ...task, queue: null, id: 0 }], task: { ...task, id: 1 } })
  await expect(run()).rejects.toThrow(reason)
})
it('stops before owner login when migrations fail', async () => {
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
it.each(['deployment', 'health', 'login', 'board', 'task', 'queue', 'final health'])(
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
        ['health', 'login', 'board', 'task', 'queue', 'final health'][index++] === step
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
    FACTORY_RELEASE_CHECK_STAGING_TOKEN: access.token,
    FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'round.service',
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
    FACTORY_SELF_DEPLOY_STAGING_TOKEN: 'gate-owner',
    FACTORY_SELF_DEPLOY_STAGING_SERVICE: 'gate.service',
  })
  expect(gate.url).toBe('https://gate.example')
  expect(gate.staging.FACTORY_RELEASE_CHECK_STAGING_DIR).toBe('/gate')
})
