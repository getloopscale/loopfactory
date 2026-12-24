import { basename, dirname } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { AppEvents, AppHooks, AppRepos, HookDelivery } from '../github/app'

import type { KnowledgeStatus } from '../../shared/knowledge'

import {
  chatItem,
  eventsItem,
  knowledgeItem,
  sandboxItem,
  setupReport,
  type KeyCheck,
} from './setup'
import { dockerAnswer, openrouterCredit, openrouterKey, providerSaid } from './setup-probes'

const full = {
  GITHUB_APP_SLUG: 'my-app',
  GITHUB_WEBHOOK_SECRET: 's',
  VERCEL_TOKEN: 't',
  VERCEL_TEAM_ID: 'team',
  VERCEL_PROJECT_ID: 'prj',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
  FACTORY_CLAUDE_BIN: process.execPath,
  FACTORY_CODEX_HOME: '/nonexistent',
}

const delivery = (statusCode: number): HookDelivery => ({
  id: '1',
  guid: 'g',
  deliveredAt: new Date(),
  statusCode,
  event: 'issues',
})

type App = AppHooks & AppRepos & AppEvents

const SETTINGS = 'https://github.com/settings/apps/my-app/permissions'

const app = (over: Partial<App> = {}): App => ({
  installations: async () => [
    {
      id: 1,
      account: 'paulo',
      type: 'User',
      selection: 'all',
      url: 'https://github.com/settings/installations/1',
    },
  ],
  owner: async () => 'paulo',
  installationRepositories: async () => [{ fullName: 'o/a', private: true, defaultBranch: 'main' }],
  hookDeliveries: async () => [delivery(200)],
  redeliver: async () => {},
  subscriptions: async () => ({
    events: [
      'check_run',
      'check_suite',
      'issue_comment',
      'issues',
      'pull_request',
      'pull_request_review',
      'pull_request_review_comment',
    ],
    settingsUrl: SETTINGS,
  }),
  ...over,
})

const item = (report: Awaited<ReturnType<typeof setupReport>>, id: string) =>
  report.items.find((i) => i.id === id)!

describe('the setup report', () => {
  it('is ready when GitHub, the webhook, the sandbox, an agent and a repository are all there', async () => {
    const report = await setupReport({ env: full, github: app(), enabledRepositories: 2 })
    expect(report.ready).toBe(true)
    expect(report.items.map((i) => [i.id, i.status])).toEqual([
      ['github', 'ok'],
      ['webhook', 'ok'],
      ['events', 'ok'],
      ['secret', 'ok'],
      ['sandbox', 'ok'],
      ['claude', 'ok'],
      ['codex', 'warn'],
      ['assistant', 'warn'],
      ['chat', 'warn'],
      ['repositories', 'ok'],
    ])
    expect(item(report, 'github').say).toEqual({ code: 'reach', values: { count: 1 } })
    expect(item(report, 'webhook').say).toEqual({ code: 'accepted', values: {} })
    expect(item(report, 'repositories').say).toEqual({ code: 'enabled', values: { count: 2 } })
    expect(item(report, 'github').detail).toBe('It reaches 1 repository.')
    expect(item(report, 'github').link?.href).toBe('https://github.com/settings/installations/1')
    expect(item(report, 'claude').detail).toBe('Paid by your subscription.')
    expect(item(report, 'repositories').detail).toBe('2 enabled.')
  })

  it('warns when the Claude Code CLI for account changes is missing', async () => {
    const report = await setupReport({
      env: { ...full, FACTORY_CLAUDE_BIN: '/nonexistent/bin/claude' },
      github: app(),
      enabledRepositories: 1,
    })
    const claude = item(report, 'claude')
    expect(claude.status).toBe('warn')
    expect(claude.detail).toContain('Claude Code CLI')
    expect(claude.detail).toContain('pnpm claude:install')
    expect(claude.detail).toContain('FACTORY_CLAUDE_BIN')
    expect(report.ready).toBe(true)
  })

  it('looks up a bare Claude command on the service PATH', async () => {
    const report = await setupReport({
      env: {
        ...full,
        FACTORY_CLAUDE_BIN: basename(process.execPath),
        PATH: dirname(process.execPath),
      },
      github: app(),
      enabledRepositories: 1,
    })
    expect(item(report, 'claude').status).toBe('ok')
  })

  it('says the App is missing when its credentials are not there, and what to run', async () => {
    const report = await setupReport({ env: full, github: undefined, enabledRepositories: 1 })
    expect(report.ready).toBe(false)
    expect(item(report, 'github')).toMatchObject({ status: 'missing' })
    expect(item(report, 'github').detail).toContain('Register a GitHub App')
    expect(report.items.some((i) => i.id === 'webhook')).toBe(false)
  })

  it('sends the owner to the install page when the App reaches no repository', async () => {
    const report = await setupReport({
      env: full,
      github: app({ installationRepositories: async () => [], installations: async () => [] }),
      enabledRepositories: 0,
    })
    expect(item(report, 'github')).toMatchObject({
      status: 'missing',
      detail: expect.stringContaining('The App is not installed on any repository yet.'),
      link: { href: 'https://github.com/apps/my-app/installations/new' },
    })
    expect(item(report, 'repositories')).toMatchObject({
      status: 'missing',
      link: { href: '/repositories' },
    })
  })

  it('reports what GitHub answered when the App cannot be used, and keeps going', async () => {
    const report = await setupReport({
      env: full,
      github: app({
        installationRepositories: async () => {
          throw new Error('GitHub answered 401 listing installations')
        },
        hookDeliveries: async () => {
          throw new Error('GitHub answered 401 listing deliveries')
        },
      }),
      enabledRepositories: 1,
    })
    expect(item(report, 'github')).toMatchObject({
      status: 'missing',
      detail: 'GitHub answered 401 listing installations',
      say: { code: 'diagnostic', values: { error: 'GitHub answered 401 listing installations' } },
    })
    expect(item(report, 'webhook')).toMatchObject({
      status: 'warn',
      detail: 'GitHub answered 401 listing deliveries',
      say: { code: 'diagnostic', values: { error: 'GitHub answered 401 listing deliveries' } },
    })
    expect(item(report, 'sandbox').status).toBe('ok')
  })

  it('warns, and does not block, when no delivery came yet or the last one was refused', async () => {
    const none = await setupReport({
      env: full,
      github: app({ hookDeliveries: async () => [] }),
      enabledRepositories: 1,
    })
    expect(item(none, 'webhook')).toMatchObject({
      status: 'warn',
      detail: 'GitHub has not delivered anything yet.',
    })
    expect(none.ready).toBe(true)

    const refused = await setupReport({
      env: full,
      github: app({ hookDeliveries: async () => [delivery(502)] }),
      enabledRepositories: 1,
    })
    expect(item(refused, 'webhook').detail).toBe('The last delivery got 502. Is the tunnel up?')
  })

  it('blocks on a missing webhook secret and a missing sandbox, and names the variables', async () => {
    const report = await setupReport({
      env: { ...full, GITHUB_WEBHOOK_SECRET: '', VERCEL_TOKEN: '' },
      github: app(),
      enabledRepositories: 1,
    })
    expect(report.ready).toBe(false)
    expect(item(report, 'secret')).toMatchObject({ status: 'missing' })
    expect(item(report, 'sandbox').detail).toContain('VERCEL_TOKEN')
  })

  it('blocks on a missing secret and a Docker daemon that does not answer, and is ready once both are there (#1201)', async () => {
    const docker = { ...full, FACTORY_SANDBOX: 'docker' }
    const broken = await setupReport({
      env: { ...docker, GITHUB_WEBHOOK_SECRET: '' },
      github: app(),
      enabledRepositories: 1,
      probes: { docker: async () => undefined },
    })
    expect(broken.ready).toBe(false)
    expect(item(broken, 'secret')).toMatchObject({
      status: 'missing',
      detail: 'GITHUB_WEBHOOK_SECRET is not set, so every delivery is refused.',
    })
    expect(item(broken, 'sandbox')).toMatchObject({ status: 'missing' })
    expect(item(broken, 'sandbox').detail).toContain('start Docker')

    const fixed = await setupReport({
      env: docker,
      github: app(),
      enabledRepositories: 1,
      probes: { docker: async () => ({ running: 0 }) },
    })
    expect(fixed.ready).toBe(true)
    expect(item(fixed, 'secret').status).toBe('ok')
    expect(item(fixed, 'sandbox').status).toBe('ok')
  })

  it('needs one agent that works, and treats having both as a choice', async () => {
    const none = await setupReport({
      env: { ...full, CLAUDE_CODE_OAUTH_TOKEN: '' },
      github: app(),
      enabledRepositories: 1,
    })
    expect(none.ready).toBe(false)
    expect(item(none, 'claude').status).toBe('missing')
    expect(item(none, 'codex').status).toBe('missing')

    const key = await setupReport({
      env: { ...full, CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: 'k' },
      github: app(),
      enabledRepositories: 1,
    })
    expect(item(key, 'claude').detail).toBe('Paid by an API key.')
  })

  it('never carries a secret in what it says', async () => {
    const report = await setupReport({
      env: {
        ...full,
        ANTHROPIC_API_KEY: 'sk-ant-SECRET-VALUE',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-SECRET',
      },
      github: app(),
      enabledRepositories: 1,
    })
    expect(JSON.stringify(report)).not.toMatch(/SECRET|VERCEL_TOKEN=|prj|team/)
  })
})

describe('the link to choose repositories', () => {
  it('opens the installation page of the account the App is on, not the install page a private App refuses', async () => {
    const report = await setupReport({ env: full, github: app(), enabledRepositories: 1 })
    expect(item(report, 'github').link).toEqual({
      action: 'choose',
      label: 'Choose which repositories it reaches',
      href: 'https://github.com/settings/installations/1',
    })
  })

  it('falls back to the install page when the installations cannot be read', async () => {
    const report = await setupReport({
      env: full,
      github: app({
        installations: async () => {
          throw new Error('no')
        },
      }),
      enabledRepositories: 1,
    })
    expect(item(report, 'github').link?.href).toBe(
      'https://github.com/apps/my-app/installations/new',
    )
  })

  it('tells who must sign in to install a private App that is not installed yet', async () => {
    const report = await setupReport({
      env: full,
      github: app({ installationRepositories: async () => [], installations: async () => [] }),
      enabledRepositories: 0,
    })
    expect(item(report, 'github').detail).toContain('only paulo can install it')
    expect(item(report, 'github').link?.href).toBe(
      'https://github.com/apps/my-app/installations/new',
    )

    const unknown = await setupReport({
      env: full,
      github: app({
        installationRepositories: async () => [],
        installations: async () => [],
        owner: async () => {
          throw new Error('no')
        },
      }),
      enabledRepositories: 0,
    })
    expect(item(unknown, 'github').detail).toContain('only its owner can install it')
  })
})

describe('the writing assistant', () => {
  const assistant = async (env: NodeJS.ProcessEnv) =>
    item(
      await setupReport({
        env: { ...full, FACTORY_ASSIST_MODEL: 'anthropic/claude-sonnet-4-6', ...env },
        github: app(),
        enabledRepositories: 1,
      }),
      'assistant',
    )

  it('is on when the key of its provider is set, and does not block when it is not', async () => {
    expect(await assistant({ ANTHROPIC_API_KEY: 'k' })).toMatchObject({ status: 'ok' })
    const off = await assistant({ ANTHROPIC_API_KEY: '' })
    expect(off).toMatchObject({ status: 'warn' })
    expect(off.detail).toContain('ANTHROPIC_API_KEY')
    const report = await setupReport({
      env: { ...full, FACTORY_ASSIST_MODEL: 'anthropic/claude-sonnet-4-6', ANTHROPIC_API_KEY: '' },
      github: app(),
      enabledRepositories: 1,
    })
    expect(report.ready).toBe(true)
  })

  it('follows the model the owner chose, and says when it cannot tell', async () => {
    expect(
      (await assistant({ FACTORY_ASSIST_MODEL: 'openrouter/x/y', OPENROUTER_API_KEY: 'k' })).status,
    ).toBe('ok')
    const missing = await assistant({ FACTORY_ASSIST_MODEL: 'openai/gpt', ANTHROPIC_API_KEY: 'k' })
    expect(missing.detail).toContain('OPENAI_API_KEY')
    expect((await assistant({ FACTORY_ASSIST_MODEL: 'mystery/model' })).detail).toContain(
      '"mystery"',
    )
  })

  it('never carries the key', async () => {
    const shown = await assistant({ ANTHROPIC_API_KEY: 'sk-ant-VERY-SECRET' })
    expect(JSON.stringify(shown)).not.toContain('VERY-SECRET')
  })
})

describe('a key OpenRouter refuses (#1137)', () => {
  const refused = { state: 'refused' as const, status: 401, said: 'User not found.' }
  const report = (env: NodeJS.ProcessEnv, check: KeyCheck | undefined) => {
    const asked: string[] = []
    return {
      asked,
      run: () =>
        setupReport({
          env: { ...full, ...env },
          github: app(),
          enabledRepositories: 1,
          probes: {
            openrouterKey: async (key) => {
              asked.push(key)
              return check
            },
            openrouterCredit: async () => 12,
          },
        }),
    }
  }

  it('is reported on the chat and on a writing assistant on OpenRouter, with what OpenRouter said, asked once', async () => {
    const { asked, run } = report(
      { OPENROUTER_API_KEY: 'sk-or-SECRET', FACTORY_ASSIST_MODEL: 'openrouter/x/y' },
      refused,
    )
    const out = await run()
    expect(asked).toHaveLength(1)
    for (const id of ['chat', 'assistant']) {
      const line = item(out, id)
      expect(line.status, id).toBe('warn')
      expect(line.detail, id).toContain('OpenRouter refuses')
      expect(line.detail, id).toContain('HTTP 401: User not found.')
      expect(line.link?.href, id).toBe('https://openrouter.ai/settings/keys')
    }
    expect(JSON.stringify(out)).not.toContain('SECRET')
    expect(out.ready).toBe(true)
  })

  it('leaves a writing assistant on another provider as it was', async () => {
    const { run } = report(
      {
        OPENROUTER_API_KEY: 'k',
        ANTHROPIC_API_KEY: 'a',
        FACTORY_ASSIST_MODEL: 'anthropic/claude-sonnet-4-6',
      },
      refused,
    )
    const out = await run()
    expect(item(out, 'assistant').status).toBe('ok')
    expect(item(out, 'chat').status).toBe('warn')
  })

  it('stays as before when the key is taken or OpenRouter could not be asked', async () => {
    for (const check of [{ state: 'accepted' } as const, undefined]) {
      const { run } = report(
        { OPENROUTER_API_KEY: 'k', FACTORY_ASSIST_MODEL: 'openrouter/x/y' },
        check,
      )
      const out = await run()
      expect(item(out, 'chat')).toMatchObject({
        status: 'ok',
        detail: 'The OpenRouter key has $12.00 left.',
      })
      expect(item(out, 'assistant').status).toBe('ok')
    }
  })

  it('is not asked without a key', async () => {
    const { asked, run } = report({ OPENROUTER_API_KEY: '' }, refused)
    await run()
    expect(asked).toEqual([])
  })

  it('says the status alone when OpenRouter said nothing readable', async () => {
    const line = await chatItem({ OPENROUTER_API_KEY: 'k' }, {}, { state: 'refused', status: 401 })
    expect(line.detail).toContain('(HTTP 401)')
  })
})

describe('asking OpenRouter whether it takes the key', () => {
  const answer = (status: number, body: string) =>
    (async () => new Response(body, { status })) as unknown as typeof fetch

  it('tells a refused key, with what OpenRouter said, from an accepted one', async () => {
    expect(await openrouterKey('k', answer(200, '{"data":{"label":"factory","usage":0}}'))).toEqual(
      { state: 'accepted' },
    )
    expect(
      await openrouterKey('k', answer(401, '{"error":{"message":"User not found.","code":401}}')),
    ).toEqual({ state: 'refused', status: 401, said: 'User not found.' })
    expect(await openrouterKey('k', answer(401, 'not json'))).toEqual({
      state: 'refused',
      status: 401,
    })
  })

  it('says nothing of the key for another answer, or none', async () => {
    for (const status of [403, 429, 500, 502]) {
      expect(await openrouterKey('k', answer(status, '{"error":{"message":"x"}}'))).toBeUndefined()
    }
    expect(
      await openrouterKey('k', (async () => {
        throw new Error('timeout')
      }) as unknown as typeof fetch),
    ).toBeUndefined()
  })

  it('sends the key only as a header, and never shows it back', async () => {
    let url = ''
    let seen: RequestInit | undefined
    const check = await openrouterKey('sk-or-SECRET', (async (u: string, init: RequestInit) => {
      url = u
      seen = init
      return new Response(
        JSON.stringify({ error: { message: 'Key sk-or-SECRET\n  is not valid' } }),
        { status: 401 },
      )
    }) as unknown as typeof fetch)
    expect(url).toBe('https://openrouter.ai/api/v1/key')
    expect((seen?.headers as Record<string, string>).authorization).toBe('Bearer sk-or-SECRET')
    expect(seen?.signal).toBeDefined()
    expect(JSON.stringify(check)).not.toContain('SECRET')
    expect(check).toEqual({ state: 'refused', status: 401, said: 'Key [key] is not valid' })
  })

  it('keeps what the provider said to one short line', () => {
    const said = providerSaid(JSON.stringify({ error: { message: 'x'.repeat(500) } }), 'k')
    expect(said).toHaveLength(200)
    expect(said?.endsWith('…')).toBe(true)
    expect(providerSaid(JSON.stringify({ error: { message: '   ' } }), 'k')).toBeUndefined()
    expect(providerSaid(JSON.stringify({ error: { message: 3 } }), 'k')).toBeUndefined()
    expect(providerSaid('null', 'k')).toBeUndefined()
  })
})

describe('the sandbox line', () => {
  it('judges Docker, not Vercel, when the factory runs on Docker, and says how many are running', async () => {
    const env = { FACTORY_SANDBOX: 'docker' }
    expect(await sandboxItem(env, { docker: async () => ({ running: 3 }) })).toMatchObject({
      status: 'ok',
      detail: 'Docker sandboxes on this machine (3 running now).',
    })
    expect(await sandboxItem(env, {})).toMatchObject({
      status: 'ok',
      detail: 'Docker sandboxes on this machine.',
    })
  })

  it('blocks when the Docker daemon does not answer, and says what to do', async () => {
    const item = await sandboxItem({ FACTORY_SANDBOX: 'docker' }, { docker: async () => undefined })
    expect(item.status).toBe('missing')
    expect(item.detail).toContain('start Docker')
  })

  it('names why the Docker daemon does not answer, and still blocks (#1218)', async () => {
    const item = await sandboxItem(
      { FACTORY_SANDBOX: 'docker' },
      { docker: async () => ({ down: 'permission denied on /var/run/docker.sock' }) },
    )
    expect(item.status).toBe('missing')
    expect(item.detail).toContain('(permission denied on /var/run/docker.sock)')
    expect(item.detail).toContain('start Docker')
  })

  it('does not call Vercel credentials a ready sandbox when Docker is the one in use', async () => {
    const item = await sandboxItem(
      { FACTORY_SANDBOX: 'docker', VERCEL_TOKEN: 't', VERCEL_TEAM_ID: 't', VERCEL_PROJECT_ID: 'p' },
      { docker: async () => undefined },
    )
    expect(item.status).toBe('missing')
  })
})

describe('what docker ps answered', () => {
  it('counts the factory sandboxes when docker answers', () => {
    expect(dockerAnswer(null, 'factory-sbx-1\nother\nfactory-sbx-2\n', '')).toEqual({ running: 2 })
    expect(dockerAnswer(null, '', '')).toEqual({ running: 0 })
  })

  const fail = (message: string, extra: object = {}) => Object.assign(new Error(message), extra)

  it('says why when it does not, in words of its own', () => {
    expect(dockerAnswer(fail('spawn docker ENOENT', { code: 'ENOENT' }), '', '')).toEqual({
      down: "the docker command is not on the server's PATH",
    })
    expect(dockerAnswer(fail('timed out', { killed: true }), '', '')).toEqual({
      down: 'no answer within 4 s',
    })
    expect(
      dockerAnswer(
        fail('Command failed', { code: 1 }),
        '',
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock\n',
      ),
    ).toEqual({ down: "the factory's service user may not open the Docker socket" })
    expect(
      dockerAnswer(
        fail('Command failed', { code: 1 }),
        '',
        'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n',
      ),
    ).toEqual({
      down: 'the Docker daemon is not running, or its socket is not where the client looks',
    })
    expect(dockerAnswer(fail('Command failed', { code: 1 }), '', '')).toEqual({
      down: 'docker ps failed',
    })
  })

  it('never repeats what docker printed, which can hold a credential (#1218)', () => {
    const secret = 'tcp://admin:hunter2@docker.internal:2376'
    const answers = [
      dockerAnswer(fail('Command failed', { code: 1 }), '', `error during connect: ${secret}`),
      dockerAnswer(fail(`Command failed: docker ps -H ${secret}`, { code: 1 }), '', ''),
      dockerAnswer(
        fail(`Command failed: ${secret}`, { code: 1 }),
        '',
        `permission denied while trying to connect to the Docker daemon socket at ${secret}`,
      ),
      dockerAnswer(
        fail(`Command failed: ${secret}`, { code: 1 }),
        '',
        `Cannot connect to the Docker daemon at ${secret}. Is the docker daemon running?`,
      ),
    ]
    for (const answer of answers) {
      expect(JSON.stringify(answer)).not.toContain('hunter2')
      expect(JSON.stringify(answer)).not.toContain('docker.internal')
    }
  })
})

describe('the E2B sandbox line', () => {
  it('is ready with a key, and says how long a sandbox may live', async () => {
    const item = await sandboxItem({ FACTORY_SANDBOX: 'e2b', E2B_API_KEY: 'e2b_x' }, {})
    expect(item).toMatchObject({ status: 'ok', detail: 'E2B sandboxes, 60 minutes each at most.' })
    expect(JSON.stringify(item)).not.toContain('e2b_x')
  })

  it('blocks without a key, naming the variable', async () => {
    const item = await sandboxItem({ FACTORY_SANDBOX: 'e2b' }, {})
    expect(item.status).toBe('missing')
    expect(item.detail).toContain('E2B_API_KEY')
  })
})

describe('the chat and guides line', () => {
  it('warns, and points at ChatGPT, when there is no OpenRouter key', async () => {
    const item = await chatItem({}, {})
    expect(item.status).toBe('warn')
    expect(item.detail).toContain('ChatGPT')
  })

  it('warns, with the page to add credit, when the key has none left', async () => {
    for (const left of [0, 0.01, -1]) {
      const item = await chatItem(
        { OPENROUTER_API_KEY: 'k' },
        { openrouterCredit: async () => left },
      )
      expect(item.status, String(left)).toBe('warn')
      expect(item.link?.href).toBe('https://openrouter.ai/settings/credits')
    }
  })

  it('is ready with credit, saying how much, and still ready when OpenRouter could not be asked', async () => {
    expect(
      await chatItem({ OPENROUTER_API_KEY: 'k' }, { openrouterCredit: async () => 12.345 }),
    ).toMatchObject({
      status: 'ok',
      detail: 'The OpenRouter key has $12.35 left.',
    })
    expect(
      await chatItem({ OPENROUTER_API_KEY: 'k' }, { openrouterCredit: async () => undefined }),
    ).toMatchObject({
      status: 'ok',
      detail: 'The OpenRouter key is set.',
    })
    expect((await chatItem({ OPENROUTER_API_KEY: 'k' }, {})).status).toBe('ok')
  })

  it('never keeps the factory from being ready: it is a warning, not a blocker', async () => {
    const report = await setupReport({
      env: { ...full, OPENROUTER_API_KEY: 'k' },
      github: app(),
      enabledRepositories: 1,
      probes: { openrouterCredit: async () => 0 },
    })
    expect(item(report, 'chat').status).toBe('warn')
    expect(report.ready).toBe(true)
  })
})

describe('asking OpenRouter for the credit left', () => {
  const answer = (body: unknown, ok = true) =>
    (async () => ({ ok, json: async () => body })) as unknown as typeof fetch

  it('is what was bought minus what was used', async () => {
    expect(
      await openrouterCredit('k', answer({ data: { total_credits: 65, total_usage: 12.5 } })),
    ).toBe(52.5)
  })

  it('says nothing when it was refused, malformed or unreachable, and sends the key only as a header', async () => {
    expect(await openrouterCredit('k', answer({}, false))).toBeUndefined()
    expect(await openrouterCredit('k', answer({ data: { total_credits: 1 } }))).toBeUndefined()
    expect(await openrouterCredit('k', answer({}))).toBeUndefined()
    expect(
      await openrouterCredit('k', (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch),
    ).toBeUndefined()
    let seen: RequestInit | undefined
    let url = ''
    await openrouterCredit('secret', (async (u: string, init: RequestInit) => {
      url = u
      seen = init
      return { ok: false }
    }) as unknown as typeof fetch)
    expect(url).not.toContain('secret')
    expect((seen?.headers as Record<string, string>).authorization).toBe('Bearer secret')
  })
})

describe('the knowledge base line', () => {
  const status = (over: Partial<KnowledgeStatus> = {}): KnowledgeStatus => ({
    repository: 'me/kb',
    branch: null,
    readBranch: 'main',
    memoryBranch: 'factory-memory',
    knowledgeSha: 'a'.repeat(40),
    memorySha: null,
    okfProblems: [],
    syncedAt: '2026-11-06T12:00:00.000Z',
    error: null,
    errorAt: null,
    pendingNotes: 1,
    writtenNotes: 3,
    ...over,
  })

  it('is optional: without a repository it asks for a look and never makes the factory not ready', async () => {
    const report = await setupReport({
      env: full,
      github: app(),
      enabledRepositories: 2,
      knowledge: status({ repository: null }),
    })
    expect(item(report, 'knowledge')).toMatchObject({ status: 'warn' })
    expect(item(report, 'knowledge')?.detail).toMatch(/^Optional\./)
  })

  it('says where the base is when the agents read it', () => {
    expect(knowledgeItem(status())).toEqual({
      say: {
        code: 'synced',
        values: {
          repository: 'me/kb',
          sha: 'aaaaaaa',
          branch: 'main',
          syncedAt: '2026-11-06T12:00:00.000Z',
          written: 3,
          pending: 1,
        },
      },
      id: 'knowledge',
      label: 'Knowledge base',
      status: 'ok',
      detail:
        'me/kb at aaaaaaa (main), synced 2026-11-06T12:00:00.000Z. 3 note(s) written, 1 waiting.',
    })
  })

  it('says the last sync failed, with what went wrong', () => {
    expect(knowledgeItem(status({ error: 'GitHub answered 401' }))).toMatchObject({
      status: 'warn',
      detail: 'me/kb: the last sync failed: GitHub answered 401',
    })
  })

  it('says it waits for the first sync', () => {
    expect(knowledgeItem(status({ knowledgeSha: null })).detail).toBe(
      'me/kb: waiting for the first sync.',
    )
  })

  it('says the agents read it, and the first thing that does not conform to OKF', () => {
    const item = knowledgeItem(status({ okfProblems: ['index.md is missing at the root'] }))
    expect(item.status).toBe('warn')
    expect(item.detail).toBe(
      'me/kb: the agents read it, but it is not an OKF bundle in everything: index.md is missing at the root.',
    )
  })

  it('says how many more things do not conform', () => {
    expect(knowledgeItem(status({ okfProblems: ['a', 'b', 'c'] })).detail).toBe(
      'me/kb: the agents read it, but it is not an OKF bundle in everything: a (and 2 more).',
    )
  })
})

describe('the events the App subscribes to', () => {
  it('says so when the App subscribes to every event the factory reads', async () => {
    expect(await eventsItem(app())).toEqual({
      say: { code: 'events', values: {} },
      id: 'events',
      label: 'Webhook events',
      status: 'ok',
      detail: 'The App subscribes to every event the factory reads.',
    })
  })

  it('warns and names the missing events when the App subscribes only to issues', async () => {
    const only = app({ subscriptions: async () => ({ events: ['issues'], settingsUrl: SETTINGS }) })
    expect(await eventsItem(only)).toEqual({
      say: {
        code: 'eventsMissing',
        values: {
          events:
            'issue_comment, pull_request_review, pull_request_review_comment, check_suite, check_run, pull_request',
        },
      },
      id: 'events',
      label: 'Webhook events',
      status: 'warn',
      detail:
        'The App does not subscribe to issue_comment, pull_request_review, pull_request_review_comment, check_suite, check_run, pull_request, so GitHub never tells the factory about them. Turn them on under "Subscribe to events".',
      link: { action: 'settings', label: 'Open the App settings', href: SETTINGS },
    })
  })

  it('names only what is missing', async () => {
    const most = app({
      subscriptions: async () => ({
        events: ['issues', 'issue_comment', 'pull_request_review', 'check_suite', 'check_run'],
        settingsUrl: SETTINGS,
      }),
    })
    const found = await eventsItem(most)
    expect(found.status).toBe('warn')
    expect(found.detail).toContain('subscribe to pull_request_review_comment, pull_request, so')
  })

  it('warns with what GitHub answered when the App cannot be read', async () => {
    const broken = app({
      subscriptions: async () => {
        throw new Error('GitHub answered 401 reading the App')
      },
    })
    expect(await eventsItem(broken)).toEqual({
      id: 'events',
      label: 'Webhook events',
      status: 'warn',
      detail: 'GitHub answered 401 reading the App',
      say: { code: 'diagnostic', values: { error: 'GitHub answered 401 reading the App' } },
    })
  })

  it('is a line of the report, and never stops the factory from being ready', async () => {
    const only = app({ subscriptions: async () => ({ events: ['issues'], settingsUrl: SETTINGS }) })
    const report = await setupReport({ env: full, github: only, enabledRepositories: 1 })
    expect(item(report, 'events').status).toBe('warn')
    expect(report.ready).toBe(true)
  })

  it('is not asked when there is no App to ask', async () => {
    const report = await setupReport({ env: full, github: undefined, enabledRepositories: 1 })
    expect(report.items.map((i) => i.id)).not.toContain('events')
  })
})

it('attaches only masked metadata to each relevant Setup line', async () => {
  const report = await setupReport({
    env: {
      ...full,
      FACTORY_SANDBOX: 'e2b',
      E2B_API_KEY: 'secret-team',
      FACTORY_ASSIST_MODEL: 'openai/model',
    },
    github: app(),
    enabledRepositories: 1,
    accounts: {
      e2b: { provider: 'e2b', lastFour: 'team', progress: 'browser' },
      openai: { provider: 'openai' },
      anthropic: { provider: 'anthropic' },
      openrouter: { provider: 'openrouter' },
    },
  })
  expect(item(report, 'sandbox').account).toEqual({
    provider: 'e2b',
    lastFour: 'team',
    progress: 'browser',
  })
  expect(item(report, 'assistant').account?.provider).toBe('openai')
  expect(item(report, 'chat').account?.provider).toBe('openrouter')
  expect(item(report, 'claude').account?.provider).toBe('anthropic')
  expect(item(report, 'codex').account?.provider).toBe('openai')
  expect(JSON.stringify(report)).not.toContain('secret-team')
})
