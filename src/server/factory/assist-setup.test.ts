import { streamAgentTurnInProcess } from 'loopzero-agents'
import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { afterEach, expect, it, vi } from 'vitest'

import { repoFile, repoTree } from './repo-reader'

vi.mock('./repo-reader', () => ({
  repoTree: vi.fn(async () => ['package.json']),
  repoFile: vi.fn(async () => '{"scripts":{"test":"node --test"}}'),
}))
vi.mock('./deps', () => ({ githubAppFromEnv: () => ({}) }))
vi.mock('../db', () => ({ getDb: () => ({}) }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('streams a repository proposal after listing and reading the manifest', async () => {
  vi.stubEnv('FACTORY_ASSIST_MODEL', 'openrouter/openai/gpt-4.1-mini')
  const repository = 'getloopscale/factory-sandbox'
  const proposal = { text: 'install: npm install\ntest: npm test', domains: [], notes: 'Uses npm.' }
  const calls = [
    ['repo_files', { repository }],
    ['repo_file', { repository, path: 'package.json' }],
    ['propose', proposal],
  ] as const
  let round = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      const call = calls[round++]
      const delta = call
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'call_' + round,
                type: 'function',
                function: { name: call[0], arguments: JSON.stringify(call[1]) },
              },
            ],
          }
        : { content: 'Ready.' }
      const data = [
        { delta, finish_reason: null },
        { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' },
      ]
        .map((choice) => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...choice }] }) + '\n\n')
        .join('')
      return new Response(data + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    }),
  )
  const { default: agent } = await import('../agents/assist-setup')
  const stream = streamAgentTurnInProcess({ default: agent }, 'sk-or-v1-' + 'a'.repeat(64), {
    message: 'kind: setup\nlanguage: en\nrepository: ' + repository + '\n\nThe owner wrote:\n',
    onError: (error) => error.message,
  })
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  expect(chunks).toContainEqual(
    expect.objectContaining({ type: 'tool-input-available', toolName: 'propose', input: proposal }),
  )
  expect(repoTree).toHaveBeenCalledWith(expect.anything(), repository)
  expect(repoFile).toHaveBeenCalledWith(expect.anything(), repository, 'package.json')
})

const readSetup = async () => {
  const { GET } = await import('../routes/panel/repositories/[owner]/[name]/setup')
  const handler = (GET as unknown as { handler: (ctx: unknown) => Promise<unknown> }).handler
  return handler({ params: { owner: 'getloopscale', name: 'factory-sandbox' } })
}

it('offers only known scripts from the enabled repository when the provider fails', async () => {
  vi.mocked(repoTree).mockResolvedValueOnce(['package.json', 'package-lock.json'])
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: {
        test: 'node --test',
        'test:integration': 'node integration.js',
        deploy: 'private command',
      },
    }),
  )
  expect(await readSetup()).toEqual({
    checks: 'install: npm ci\ntest: npm test',
    integration: 'integration: npm run test:integration',
  })
})

it('offers nothing if the repository reader refuses access', async () => {
  vi.mocked(repoFile).mockClear()
  vi.mocked(repoTree).mockRejectedValueOnce(new Error('disabled'))
  expect(await readSetup()).toBeNull()
  expect(repoFile).not.toHaveBeenCalled()
})

it('can recheck a merged project that has only a test script', async () => {
  expect(await readSetup()).toEqual({
    checks: 'install: npm install\ntest: npm test',
    integration: 'merged-test: npm test',
  })
})

it('never takes a command from the package manager field', async () => {
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({ packageManager: 'other', scripts: { test: 'node --test' } }),
  )
  expect(await readSetup()).toBeNull()
})

it('keeps the manifest suggestions owner-only', async () => {
  const { GET } = await import('../routes/panel/repositories/[owner]/[name]/setup')
  const policy = GET.policy as RoutePolicy<unknown, unknown, unknown>
  const input = { query: {}, body: {}, params: { owner: 'o', name: 'r' } }
  expect(await evaluateRoutePolicy(policy, { ...input, subject: null })).toMatchObject({
    allowed: false,
  })
  expect(await evaluateRoutePolicy(policy, { ...input, subject: { id: 'owner' } })).toEqual({
    allowed: true,
  })
})

it.each([
  ['pnpm-lock.yaml', 'corepack enable && pnpm install --frozen-lockfile', 'pnpm'],
  ['yarn.lock', 'corepack enable && yarn install', 'yarn'],
])('honours %s when proposing checks', async (lock, install, manager) => {
  vi.mocked(repoTree).mockResolvedValueOnce(['package.json', lock])
  expect(await readSetup()).toMatchObject({ checks: `install: ${install}\ntest: ${manager} test` })
})
