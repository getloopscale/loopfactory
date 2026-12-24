import { streamAgentTurnInProcess } from 'loopzero-agents'
import { evaluateRoutePolicy, type RoutePolicy } from 'loopzero/server/define'
import { afterEach, expect, it, vi } from 'vitest'

import { repoFile, repoTree } from './repo-reader'

vi.mock('./repo-reader', { spy: true })
vi.mock('./deps', () => ({
  githubAppFromEnv: () => ({ installationToken: async () => ({ token: 'test' }) }),
}))
vi.mock('../db', () => ({
  getDb: () => ({
    transaction: async () => [],
    select: () => ({
      from: () => ({
        where: async () => [
          { enabled: true, fullName: 'getloopscale/factory-sandbox', baseBranch: 'work/branch' },
        ],
      }),
    }),
  }),
}))

const manifest = '{"scripts":{"test":"node --test"}}'
function github(url: string, files = ['package.json'], truncated = false) {
  const repo = 'https://api.github.com/repos/getloopscale/factory-sandbox'
  if (url === repo + '/contents/package.json?ref=work%2Fbranch') return new Response(manifest)
  if (url.startsWith(repo + '/git/trees/work%2Fbranch')) {
    return Response.json({ tree: files.map((path) => ({ type: 'blob', path })), truncated })
  }
  throw new Error('Unexpected repository request')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it.each([false, true])(
  'streams a repository proposal after reading the manifest (GitHub truncated %s)',
  async (truncated) => {
    vi.stubEnv('FACTORY_ASSIST_MODEL', 'openrouter/openai/gpt-4.1-mini')
    const repository = 'getloopscale/factory-sandbox'
    const proposal = { text: 'install: npm ci\ntest: npm test', domains: [], notes: 'Uses npm.' }
    const calls = [
      ['repo_files', { repository }],
      ['repo_file', { repository, path: 'package.json' }],
      ['propose', proposal],
    ] as const
    const requests: string[] = []
    let round = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (String(url).startsWith('https://api.github.com/')) {
          if (truncated && url.includes('?recursive=1')) return github(url, earlier, true)
          return github(url, [...earlier, 'package.json', 'package-lock.json'])
        }
        requests.push(String(init.body))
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
          .map(
            (choice) => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...choice }] }) + '\n\n',
          )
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
      expect.objectContaining({
        type: 'tool-input-available',
        toolName: 'propose',
        input: proposal,
      }),
    )
    expect(requests[1]).toContain('package.json')
    expect(requests[1]).not.toContain('requirements-300.txt')
    expect(requests[1]).toContain('package-lock.json')
    expect(requests[2]).toContain('node --test')
    expect(repoTree).toHaveBeenCalledWith(expect.anything(), repository)
    expect(repoFile).toHaveBeenCalledWith(expect.anything(), repository, 'package.json')
  },
)

const readSetup = async () => {
  const { GET } = await import('../routes/panel/repositories/[owner]/[name]/setup')
  const handler = (GET as unknown as { handler: (ctx: unknown) => Promise<unknown> }).handler
  return handler({ params: { owner: 'getloopscale', name: 'factory-sandbox' } })
}

it('offers only known scripts from the enabled repository when the provider fails', async () => {
  vi.mocked(repoTree).mockResolvedValueOnce(['package.json', 'package-lock.json'])
  vi.stubGlobal('fetch', (url: string) => github(url))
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

it('does not duplicate ordinary tests as integration checks', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  expect(await readSetup()).toEqual({
    checks: 'install: npm install\ntest: npm test',
    integration: null,
  })
})

it('never takes a command from the package manager field', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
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
  ['npm-shrinkwrap.json', 'npm ci', 'npm'],
  ['yarn.lock', 'corepack enable && yarn install', 'yarn'],
])('honours %s when proposing checks', async (lock, install, manager) => {
  vi.stubGlobal('fetch', (url: string) => github(url, ['package.json', lock]))
  expect(await readSetup()).toMatchObject({ checks: `install: ${install}\ntest: ${manager} test` })
})

it('skips integration scripts identical to ordinary checks', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: { test: 'node --test', 'test:integration': 'node --test ', e2e: 'playwright test' },
    }),
  )
  expect(await readSetup()).toMatchObject({ integration: 'integration: npm run e2e' })
})

const earlier = Array.from({ length: 301 }, (_, i) => 'requirements-' + i + '.txt')
it.each([
  ['manifest', [...earlier, 'package.json']],
  ['lockfile', ['package.json', ...earlier, 'pnpm-lock.yaml']],
] as const)('finds the root %s beyond the assistant listing limit', async (what, paths) => {
  const fetch = vi.fn(async (url: string) => github(url, [...paths]))
  vi.stubGlobal('fetch', fetch)
  expect(await readSetup()).toEqual({
    checks:
      what === 'manifest'
        ? 'install: npm install\ntest: npm test'
        : 'install: corepack enable && pnpm install --frozen-lockfile\ntest: pnpm test',
    integration: null,
  })
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/getloopscale/factory-sandbox/git/trees/work%2Fbranch',
    'https://api.github.com/repos/getloopscale/factory-sandbox/contents/package.json?ref=work%2Fbranch',
  ])
})

it('does not guess npm from an incomplete GitHub root listing', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url, ['package.json'], true))
  expect(await readSetup()).toBeNull()
})

it.each(['test', 'lint', 'typecheck', 'build', 'test:integration', 'test:e2e', 'e2e'])(
  'excludes the npm failing placeholder from %s',
  async (name) => {
    vi.stubGlobal('fetch', (url: string) => github(url))
    vi.mocked(repoFile).mockResolvedValueOnce(
      JSON.stringify({
        scripts: { [name]: 'echo "Error: no test specified" && exit 1' },
      }),
    )
    expect(await readSetup()).toEqual({ checks: null, integration: null })
  },
)

it('keeps useful scripts when a failing placeholder precedes them', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: {
        test: "echo 'Error: no test specified' && exit 1",
        lint: 'eslint .',
        'test:integration': 'exit 1',
        'test:e2e': 'playwright test',
      },
    }),
  )
  expect(await readSetup()).toEqual({
    checks: 'install: npm install\nlint: npm run lint',
    integration: 'integration: npm run test:e2e',
  })
})

it('excludes an integration alias for an ordinary test', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: { test: 'node --test', 'test:integration': 'npm test', e2e: 'npm run test' },
    }),
  )
  expect(await readSetup()).toMatchObject({ integration: null })
})

it.each(
  ['test', 'typecheck', 'lint', 'build'].flatMap((ordinary) =>
    ['test:integration', 'test:e2e', 'e2e'].map((integration) => ({ ordinary, integration })),
  ),
)('skips $integration when $ordinary already runs it', async ({ ordinary, integration }) => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: { [ordinary]: 'npm run ' + integration, [integration]: 'node --test' },
    }),
  )
  expect(await readSetup()).toEqual({
    checks:
      'install: npm install\n' +
      ordinary +
      ': npm ' +
      (ordinary === 'test' ? 'test' : 'run ' + ordinary),
    integration: null,
  })
})

it.each(['npm', 'pnpm', 'yarn'])(
  'resolves %s aliases on both sides before choosing the next distinct suite',
  async (manager) => {
    vi.stubGlobal('fetch', (url: string) => github(url))
    vi.mocked(repoFile).mockResolvedValueOnce(
      JSON.stringify({
        packageManager: manager,
        scripts: {
          test: manager + (manager === 'npm' ? ' run-script suite' : ' suite'),
          suite: 'node --test',
          'test:integration': manager + ' run suite',
          'test:e2e': manager + ' test',
          e2e: 'playwright test',
        },
      }),
    )
    expect(await readSetup()).toMatchObject({ integration: 'integration: ' + manager + ' run e2e' })
  },
)

it('skips cyclic aliases and aliases to failing placeholders', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: {
        test: 'npm run e2e',
        e2e: 'npm test',
        'test:integration': 'npm run stub',
        stub: 'exit 1',
      },
    }),
  )
  expect(await readSetup()).toEqual({ checks: null, integration: null })
})

it('keeps package manager commands that do not name a script', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: {
        test: 'yarn vitest',
        lint: 'npm audit',
        build: 'npm run missing',
        e2e: 'yarn playwright',
      },
    }),
  )
  expect(await readSetup()).toEqual({
    checks: 'install: npm install\ntest: npm test\nlint: npm run lint',
    integration: 'integration: npm run e2e',
  })
})

it('follows quoted aliases and npm test shorthand without dropping a distinct command with arguments', async () => {
  vi.stubGlobal('fetch', (url: string) => github(url))
  vi.mocked(repoFile).mockResolvedValueOnce(
    JSON.stringify({
      scripts: {
        test: 'npm run "test:integration"',
        'test:integration': 'node --test',
        'test:e2e': 'npm t',
        e2e: 'npm test -- --browser',
      },
    }),
  )
  expect(await readSetup()).toMatchObject({ integration: 'integration: npm run e2e' })
})
