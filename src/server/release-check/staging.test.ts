import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  type DeployCommand,
  deployFromEnv,
  deployStaging,
  readRepositories,
  readServed,
  readSetup,
  selectRepository,
  servedReason,
  setupReason,
  stagingWorkers,
  stagingPreflight,
  type Served,
  type SetupRead,
  workerPattern,
} from './staging'
import { retiredCredentials } from '../panel/retired-credentials'
import { setupReport } from '../panel/setup'

const SHA = 'b'.repeat(40)
const OLD = 'ab40351b'.padEnd(40, '0')
const ROUND = { tag: 'v0.24.0', sha: SHA }

describe('servedReason', () => {
  it('is nothing when staging serves the tag’s commit', () => {
    expect(servedReason({ commit: SHA }, ROUND)).toBeUndefined()
  })

  it('names the commit staging serves instead', () => {
    expect(servedReason({ commit: OLD }, ROUND)).toBe(
      'staging serves commit ab40351b0000, not v0.24.0 (bbbbbbbbbbbb)',
    )
  })

  it('never takes an unknown build for the tag’s', () => {
    expect(servedReason({ commit: null }, ROUND)).toBe(
      'staging serves a build that does not name its commit, not v0.24.0 (bbbbbbbbbbbb)',
    )
    expect(servedReason({ error: 'fetch failed' }, ROUND)).toBe(
      'staging did not say which commit it serves: fetch failed',
    )
  })
})

/** A clock that `sleep` moves, and a staging that answers `answers` in turn (the last one again). */
function clock(answers: Served[]) {
  let t = 0
  const reads: number[] = []
  return {
    reads,
    setup: async () => READY,
    repositories: async () => LISTED,
    testRepositories: ['o/test-repo'],
    canary: async (_repository: string) => undefined,
    now: () => t,
    sleep: async (ms: number) => void (t += ms),
    served: async () => {
      reads.push(t)
      return answers[Math.min(reads.length - 1, answers.length - 1)]
    },
  }
}

describe('stagingPreflight', () => {
  it.each([
    ['served', 'health'],
    ['setup', 'setup'],
    ['repositories', 'repositories'],
    ['canary', 'canary'],
  ] as const)('keeps the failed step when %s throws', async (operation, step) => {
    const staging = clock([{ commit: SHA }])
    staging[operation] = async () => {
      throw new Error('Staging disconnected')
    }
    expect(await stagingPreflight(staging, ROUND)).toEqual({
      step,
      reason: 'Staging disconnected',
    })
  })

  it('deploys the tag, then waits for staging to come back on its commit', async () => {
    const deployed: string[] = []
    const c = clock([{ error: 'ECONNREFUSED' }, { commit: OLD }, { commit: SHA }])
    const reason = await stagingPreflight(
      { ...c, deploy: async (tag) => void deployed.push(tag) },
      ROUND,
    )
    expect(reason).toBeUndefined()
    expect(deployed).toEqual(['v0.24.0'])
    expect(c.reads).toHaveLength(3)
  })

  it('gives up with the reason once the wait is over', async () => {
    const c = clock([{ commit: OLD }])
    const reason = await stagingPreflight({ ...c, deploy: async () => {}, waitMs: 10_000 }, ROUND)
    expect(reason?.reason).toContain('staging serves commit ab40351b0000')
    expect(c.reads.at(-1)).toBeGreaterThanOrEqual(10_000)
  })

  it('reads staging once, with no wait, when nothing deploys it', async () => {
    const c = clock([{ commit: OLD }, { commit: SHA }])
    expect((await stagingPreflight(c, ROUND))?.reason).toContain('staging serves commit')
    expect(c.reads).toEqual([0])
  })

  it('reads nothing after a deploy that failed, and says why', async () => {
    const c = clock([{ commit: SHA }])
    const reason = await stagingPreflight(
      {
        ...c,
        deploy: async () => {
          throw new Error('staging was not deployed: the build of v0.24.0 failed')
        },
      },
      ROUND,
    )
    expect(reason?.reason).toBe(
      'staging could not be deployed to v0.24.0: staging was not deployed: the build of v0.24.0 failed',
    )
    expect(c.reads).toEqual([])
  })
})

const ok = (id: string, label: string) => ({ id, label, status: 'ok' as const, detail: 'Set.' })
const READY: SetupRead = {
  report: {
    ready: true,
    items: [
      ok('github', 'GitHub App'),
      ok('webhook', 'Webhook'),
      ok('secret', 'Webhook secret'),
      ok('sandbox', 'Sandbox'),
    ],
  },
}
const UNCONFIGURED: SetupRead = {
  report: {
    ready: false,
    items: [
      {
        id: 'github',
        label: 'GitHub App',
        status: 'missing',
        detail: 'GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH are not set.',
      },
      {
        id: 'secret',
        label: 'Webhook secret',
        status: 'missing',
        detail: 'GITHUB_WEBHOOK_SECRET is not set, so every delivery is refused.',
      },
      {
        id: 'sandbox',
        label: 'Sandbox',
        status: 'missing',
        detail: 'FACTORY_SANDBOX is docker, but the Docker daemon does not answer.',
      },
      { id: 'claude', label: 'Claude Code', status: 'missing', detail: 'Not signed in.' },
    ],
  },
}

describe('setupReason', () => {
  it('is nothing when the App, the webhook secret and the sandbox are there', () => {
    expect(setupReason(READY)).toBeUndefined()
  })

  it('blocks when Setup only warns about the webhook secret', () => {
    const items = READY.report.items.map((item) =>
      item.id === 'secret'
        ? { ...item, status: 'warn' as const, detail: 'Check the secret.' }
        : item,
    )
    expect(setupReason({ report: { ready: false, items } })).toBe(
      'staging is not set up for a journey: Webhook secret: Check the secret.',
    )
  })

  it('blocks on a webhook delivery warning even with the secret configured', () => {
    const warned: SetupRead = {
      report: {
        ready: false,
        items: [
          ok('github', 'GitHub App'),
          { ...ok('webhook', 'Webhook'), status: 'warn', detail: 'Last delivery failed.' },
          ok('secret', 'Webhook secret'),
          ok('sandbox', 'Sandbox'),
        ],
      },
    }
    expect(setupReason(warned)).toContain('Webhook: Last delivery failed.')
  })

  it('names every missing prerequisite with what Setup said, and nothing else', () => {
    expect(setupReason(UNCONFIGURED)).toBe(
      'staging is not set up for a journey: ' +
        'GitHub App: GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH are not set. ' +
        'webhook: not in the report ' +
        'Webhook secret: GITHUB_WEBHOOK_SECRET is not set, so every delivery is refused. ' +
        'Sandbox: FACTORY_SANDBOX is docker, but the Docker daemon does not answer.',
    )
  })

  it('never takes a report without a prerequisite, or no report, for a ready staging', () => {
    expect(setupReason({ report: { ready: true, items: [ok('github', 'GitHub App')] } })).toBe(
      'staging is not set up for a journey: webhook: not in the report secret: not in the report sandbox: not in the report',
    )
    expect(setupReason({ error: 'the staging panel answered 401 to the sign-in' })).toBe(
      "staging's Setup could not be read: the staging panel answered 401 to the sign-in",
    )
  })

  it('never takes a prerequisite reported twice for a present one, in either order', () => {
    const missing = {
      id: 'github',
      label: 'GitHub App',
      status: 'missing' as const,
      detail: 'Not set.',
    }
    const rest = [
      ok('webhook', 'Webhook'),
      ok('secret', 'Webhook secret'),
      ok('sandbox', 'Sandbox'),
    ]
    for (const pair of [
      [ok('github', 'GitHub App'), missing],
      [missing, ok('github', 'GitHub App')],
    ]) {
      expect(setupReason({ report: { ready: true, items: [...pair, ...rest] } })).toBe(
        'staging is not set up for a journey: github: reported 2 times, so it cannot be told',
      )
    }
    const twiceOk = [ok('github', 'GitHub App'), ok('github', 'GitHub App'), ...rest]
    expect(setupReason({ report: { ready: true, items: twiceOk } })).toContain(
      'github: reported 2 times',
    )
  })
})

describe('stagingPreflight and Setup', () => {
  it('reads Setup once staging serves the tag’s commit, and ends with what is missing', async () => {
    const c = clock([{ commit: SHA }])
    let reads = 0
    const reason = await stagingPreflight(
      { ...c, setup: async () => (reads++, UNCONFIGURED) },
      ROUND,
    )
    expect(reads).toBe(1)
    expect(reason?.reason).toContain('GitHub App: GITHUB_APP_ID')
  })

  it('goes on when Setup has every prerequisite', async () => {
    expect(
      await stagingPreflight({ ...clock([{ commit: SHA }]), setup: async () => READY }, ROUND),
    ).toBeUndefined()
  })

  it('ends with a useful reason when Setup cannot be read or is not a report', async () => {
    for (const error of [
      'the staging panel answered 401 to the sign-in',
      '/api/panel/setup answered something that is not a report',
    ]) {
      expect(
        await stagingPreflight(
          { ...clock([{ commit: SHA }]), setup: async () => ({ error }) },
          ROUND,
        ),
      ).toEqual({ step: 'setup', reason: `staging's Setup could not be read: ${error}` })
    }
  })

  it('reads no Setup of a staging that serves another commit', async () => {
    let reads = 0
    const reason = await stagingPreflight(
      { ...clock([{ commit: OLD }]), setup: async () => (reads++, READY) },
      ROUND,
    )
    expect(reason?.reason).toContain('staging serves commit')
    expect(reads).toBe(0)
  })
})

describe('the Setup staging reports (#1203)', () => {
  // What staging's own Setup builds, not a fixture: the round must stop on the report the panel serves.
  const unconfigured = () =>
    setupReport({
      env: { FACTORY_SANDBOX: 'docker', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' },
      github: undefined,
      enabledRepositories: 0,
      probes: { docker: async () => undefined },
    })

  it('names the missing App, webhook secret and Docker daemon, and is never ready', async () => {
    const report = await unconfigured()
    expect(report.ready).toBe(false)
    const reason = setupReason({ report })
    expect(reason).toMatch(/^staging is not set up for a journey: /)
    expect(reason).toContain(
      'GitHub App: GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH are not set',
    )
    expect(reason).toContain(
      'Webhook secret: GITHUB_WEBHOOK_SECRET is not set, so every delivery is refused.',
    )
    expect(reason).toContain(
      'Sandbox: FACTORY_SANDBOX is docker, but the Docker daemon does not answer.',
    )
  })

  it('keeps the round from its first agent on such a staging', async () => {
    const report = await unconfigured()
    expect(
      await stagingPreflight(
        { ...clock([{ commit: SHA }]), setup: async () => ({ report }) },
        ROUND,
      ),
    ).toMatchObject({ step: 'setup', reason: expect.stringContaining('GitHub App: GITHUB_APP_ID') })
  })

  it('names an App installed on no repository', async () => {
    const report = await setupReport({
      env: { FACTORY_SANDBOX: 'docker', GITHUB_WEBHOOK_SECRET: 's', GITHUB_APP_SLUG: 'staging' },
      github: {
        installations: async () => [],
        owner: async () => 'paulo',
        installationRepositories: async () => [],
        hookDeliveries: async () => [],
        redeliver: async () => {},
        subscriptions: async () => ({ events: [], settingsUrl: 'https://github.com' }),
      },
      enabledRepositories: 0,
      probes: { docker: async () => ({ running: 0 }) },
    })
    expect(setupReason({ report })).toBe(
      'staging is not set up for a journey: GitHub App: The App is not installed on any repository yet. ' +
        'It is private, so only paulo can install it: sign in to GitHub as that account first. Webhook: GitHub has not delivered anything yet.',
    )
  })
})

describe('readSetup', () => {
  const ACCESS = { url: 'https://staging.example/panel', key: 'lfk_' + 's'.repeat(43) }
  const staging = (setup: () => Response) => {
    const asked: { url: string; authorization: string | null; cookie: string | null }[] = []
    const fetcher = (async (url: URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      asked.push({
        url: String(url),
        authorization: headers.get('authorization'),
        cookie: headers.get('cookie'),
      })
      return setup()
    }) as unknown as typeof fetch
    return { asked, fetcher }
  }

  it('reads the report with the machine key as a bearer, in one request and no sign-in', async () => {
    const s = staging(() => new Response(JSON.stringify(UNCONFIGURED.report)))
    expect(await readSetup(ACCESS, s.fetcher)).toEqual(UNCONFIGURED)
    expect(s.asked).toEqual([
      {
        url: 'https://staging.example/api/panel/setup',
        authorization: `Bearer ${ACCESS.key}`,
        cookie: null,
      },
    ])
  })

  it('says what the panel answered to a refused key or read, never the key', async () => {
    const refused = (async () => new Response('', { status: 401 })) as unknown as typeof fetch
    const read = await readSetup(ACCESS, refused)
    expect(read).toEqual({ error: '/api/panel/setup answered 401' })
    expect(JSON.stringify(read)).not.toContain(ACCESS.key)
    expect(
      await readSetup(ACCESS, staging(() => new Response('', { status: 503 })).fetcher),
    ).toEqual({ error: '/api/panel/setup answered 503' })
  })

  it('is an error for an answer that is not a report', async () => {
    for (const body of ['<html>', JSON.stringify({ ready: true }), JSON.stringify({ items: 3 })]) {
      expect(await readSetup(ACCESS, staging(() => new Response(body)).fetcher)).toEqual({
        error: '/api/panel/setup answered something that is not a report',
      })
    }
  })

  it('is an error for a read that failed', async () => {
    const failing = staging(() => {
      throw new Error('fetch failed')
    })
    expect(await readSetup(ACCESS, failing.fetcher)).toEqual({ error: 'fetch failed' })
  })
})

const LISTED = {
  repositories: [
    { fullName: 'o/test-repo', reachable: true, enabled: true },
    { fullName: 'o/gone', reachable: false, enabled: true },
  ],
}

describe('selectRepository', () => {
  it('selects a configured test repository by its canonical name regardless of case', () => {
    expect(selectRepository(LISTED, ['o/test-repo'])).toEqual({ repository: 'o/test-repo' })
    expect(selectRepository(LISTED, ['O/Test-Repo', 'o/other'])).toEqual({
      repository: 'o/test-repo',
    })
  })

  it('refuses to start a canary on an arbitrary reachable repository without a test list', async () => {
    const calls: string[] = []
    const result = await stagingPreflight(
      {
        ...clock([{ commit: SHA }]),
        testRepositories: [],
        canary: async (repository) => (calls.push(repository), undefined),
      },
      ROUND,
    )
    expect(result).toEqual({
      step: 'repositories',
      reason: 'No test repository is configured for the staging canary.',
    })
    expect(calls).toEqual([])
  })

  it('names the test repositories when none of them is reachable', () => {
    expect(selectRepository(LISTED, ['o/gone', 'o/other'])).toEqual({
      error: 'Staging has no enabled, reachable test repository among o/gone, o/other.',
    })
  })

  it('refuses an empty or unreachable list, and a list that could not be read', () => {
    const unavailable = { error: 'Staging has no enabled, reachable test repository among o/gone.' }
    expect(selectRepository({ repositories: [] }, ['o/gone'])).toEqual(unavailable)
    expect(
      selectRepository(
        { repositories: [{ fullName: 'o/gone', reachable: false, enabled: true }] },
        ['o/gone'],
      ),
    ).toEqual(unavailable)
    expect(selectRepository({ error: 'fetch failed' }, ['o/test-repo'])).toEqual({
      error: "staging's repositories could not be read: fetch failed",
    })
  })

  it('refuses a reachable test repository that is disabled', () => {
    expect(
      selectRepository(
        { repositories: [{ fullName: 'o/test-repo', reachable: true, enabled: false }] },
        ['o/test-repo'],
      ),
    ).toEqual({ error: 'Staging has no enabled, reachable test repository among o/test-repo.' })
  })
})

describe('stagingPreflight and the repositories', () => {
  it('reads the repositories after Setup is ready, and ends with what is missing', async () => {
    const order: string[] = []
    const reason = await stagingPreflight(
      {
        ...clock([{ commit: SHA }]),
        setup: async () => (order.push('setup'), READY),
        repositories: async () => (order.push('repositories'), { repositories: [] }),
        testRepositories: ['o/test-repo'],
      },
      ROUND,
    )
    expect(order).toEqual(['setup', 'repositories'])
    expect(reason?.reason).toBe(
      'Staging has no enabled, reachable test repository among o/test-repo.',
    )
  })

  it('checks the canary last and preserves its failure step', async () => {
    const calls: string[] = []
    const result = await stagingPreflight(
      {
        ...clock([{ commit: SHA }]),
        setup: async () => (calls.push('setup'), READY),
        repositories: async () => (calls.push('repositories'), LISTED),
        canary: async (repository) => (calls.push(repository), 'timed out'),
      },
      ROUND,
    )
    expect(calls).toEqual(['setup', 'repositories', 'o/test-repo'])
    expect(result).toEqual({ step: 'canary', reason: 'timed out' })
  })

  it('goes on when a test repository is reachable', async () => {
    expect(
      await stagingPreflight(
        {
          ...clock([{ commit: SHA }]),
          setup: async () => READY,
          repositories: async () => LISTED,
          testRepositories: ['o/test-repo'],
        },
        ROUND,
      ),
    ).toBeUndefined()
  })

  it('reads no repositories when Setup is missing a prerequisite', async () => {
    let reads = 0
    const reason = await stagingPreflight(
      {
        ...clock([{ commit: SHA }]),
        setup: async () => UNCONFIGURED,
        repositories: async () => (reads++, LISTED),
      },
      ROUND,
    )
    expect(reason?.reason).toContain('GitHub App: GITHUB_APP_ID')
    expect(reads).toBe(0)
  })
})

describe('readRepositories', () => {
  const ACCESS = { url: 'https://staging.example/panel', key: 'lfk_' + 'r'.repeat(43) }
  const staging = (list: () => Response) => {
    const asked: { url: string; authorization: string | null }[] = []
    const fetcher = (async (url: URL, init?: RequestInit) => {
      asked.push({
        url: String(url),
        authorization: new Headers(init?.headers).get('authorization'),
      })
      return list()
    }) as unknown as typeof fetch
    return { asked, fetcher }
  }
  const view = (extra: object) =>
    new Response(
      JSON.stringify({ ...LISTED, agents: [], installations: [], error: null, ...extra }),
    )

  it('reads the list with the machine key as a bearer, in one request', async () => {
    const s = staging(() => view({}))
    expect(await readRepositories(ACCESS, s.fetcher)).toEqual(LISTED)
    expect(s.asked).toEqual([
      {
        url: 'https://staging.example/api/panel/repositories',
        authorization: `Bearer ${ACCESS.key}`,
      },
    ])
  })

  it('is an error when the App is not connected or GitHub could not be asked', async () => {
    expect(
      await readRepositories(
        ACCESS,
        staging(() => view({ repositories: [], notConfigured: 'github_app' })).fetcher,
      ),
    ).toEqual({ error: 'the GitHub App is not connected, so no repository is listed' })
    expect(
      await readRepositories(ACCESS, staging(() => view({ error: 'Bad credentials' })).fetcher),
    ).toEqual({ error: 'GitHub could not be asked: Bad credentials' })
  })

  it('is an error for a refusal, an answer that is not a list, or a failed read', async () => {
    const refused = (async () => new Response('', { status: 401 })) as unknown as typeof fetch
    const read = await readRepositories(ACCESS, refused)
    expect(read).toEqual({ error: '/api/panel/repositories answered 401' })
    expect(JSON.stringify(read)).not.toContain(ACCESS.key)
    expect(
      await readRepositories(ACCESS, staging(() => new Response('', { status: 503 })).fetcher),
    ).toEqual({ error: '/api/panel/repositories answered 503' })
    expect(await readRepositories(ACCESS, staging(() => new Response('<html>')).fetcher)).toEqual({
      error: '/api/panel/repositories answered something that is not a list',
    })
    const failing = staging(() => {
      throw new Error('fetch failed')
    })
    expect(await readRepositories(ACCESS, failing.fetcher)).toEqual({ error: 'fetch failed' })
  })
})

describe('readServed', () => {
  const answering = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  it('reads the commit staging’s health names', async () => {
    let asked = ''
    const fetcher = (async (url: URL) => {
      asked = String(url)
      return new Response(JSON.stringify({ status: 'ok', commit: SHA }))
    }) as unknown as typeof fetch
    expect(await readServed('https://staging.example/panel', fetcher)).toEqual({ commit: SHA })
    expect(asked).toBe('https://staging.example/api/health')
  })

  it('is an unknown commit for a health answer without one', async () => {
    expect(await readServed('https://s.example', answering(200, { status: 'ok' }))).toEqual({
      commit: null,
    })
  })

  it('is an error for a refusal or a failed read', async () => {
    expect(await readServed('https://s.example', answering(502, {}))).toEqual({
      error: '/api/health answered 502',
    })
    const failing = (async () => {
      throw new Error('fetch failed')
    }) as unknown as typeof fetch
    expect(await readServed('https://s.example', failing)).toEqual({ error: 'fetch failed' })
  })
})

const STAGING_DB = 'postgres://staging:s@localhost:54329/staging'
const CALLER_DB = 'postgres://factory:f@localhost:54329/factory'
const LIST_WORKERS =
  'systemctl --user list-units --plain --no-legend --all loopfactory-staging-worker@*.service'
const WANTED = 'systemctl --user show --property=Wants --value default.target'

describe('deployStaging', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /**
   * A staging checkout beside this one, with git, pnpm and systemctl replaced by a recorder of how they were called
   * and the DATABASE_URL they saw. `fails` names the call that fails.
   */
  function setup({
    fails,
    envFile = `DATABASE_URL=${STAGING_DB}\n`,
  }: { fails?: string; envFile?: string | null } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'staging-deploy-'))
    roots.push(root)
    const staging = join(root, 'staging')
    const here = join(root, 'production')
    mkdirSync(staging)
    mkdirSync(here)
    if (envFile !== null) writeFileSync(join(staging, '.env.local'), envFile)
    const calls: string[] = []
    const run: DeployCommand = async (command, args, { cwd, env }) => {
      const call = [command, ...args].join(' ')
      calls.push(call)
      expect(cwd).toBe(realpathSync(staging))
      expect(env.DATABASE_URL).toBe(STAGING_DB)
      if (call === fails) throw new Error('it failed')
      return call.startsWith('git rev-parse ') ? `${SHA}\n` : ''
    }
    const env = {
      DATABASE_URL: CALLER_DB,
      FACTORY_RELEASE_CHECK_STAGING_DIR: staging,
      FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'loopfactory-staging.service',
    }
    return { staging, here, calls, run, env }
  }

  it.each([true, false])(
    'prunes only the verified staging checkout (healthy=%s)',
    async (healthy) => {
      const { here, calls, run, env } = setup()
      const c = clock(healthy ? [{ commit: OLD }, { commit: SHA }] : [{ commit: OLD }])
      const prune = 'pnpm run --if-present assets:prune'
      const result = await stagingPreflight(
        {
          ...c,
          deploy: deployFromEnv(env, here, run),
          served: async () => {
            calls.push('health')
            return c.served()
          },
          waitMs: 2000,
        },
        ROUND,
      )
      if (healthy) {
        expect(result).toBeUndefined()
        expect(calls.slice(-3)).toEqual(['health', 'health', prune])
      } else {
        expect(result?.step).toBe('health')
        expect(calls).not.toContain(prune)
      }
    },
  )

  it('refuses a moved gate tag before installing or migrating', async () => {
    const { here, run, calls, env } = setup()
    await expect(deployStaging('v0.24.0', env, here, run, OLD)).rejects.toThrow('tag moved')
    expect(calls.at(-1)).toBe('git rev-parse refs/tags/v0.24.0^{commit}')
    expect(calls.some((call) => call.startsWith('git checkout'))).toBe(false)
  })

  it('checks HEAD again before running any gate build commands', async () => {
    const { here, run, calls, env } = setup()
    const changed: DeployCommand = async (command, args, options) => {
      const output = await run(command, args, options)
      return args[0] === 'rev-parse' && args[1] === 'HEAD' ? OLD : output
    }
    await expect(deployStaging('v0.24.0', env, here, changed, SHA)).rejects.toThrow('tag moved')
    expect(calls.at(-1)).toBe('git rev-parse HEAD')
    expect(calls.some((call) => call.startsWith('pnpm '))).toBe(false)
  })

  it('pins the gate checkout to the authorized commit and isolates staging commands from caller secrets', async () => {
    const { here, run, calls, env } = setup()
    const caller = {
      ...env,
      PATH: '/bin',
      GITHUB_APP_PRIVATE_KEY: 'caller',
      FACTORY_SELF_DEPLOY_STAGING_KEY: 'lfk_owner',
      UNRELATED_SECRET: 'private',
    }
    await deployStaging(
      'v0.24.0',
      caller,
      here,
      async (command, args, options) => {
        expect(options.env.PATH).toBe('/bin')
        expect(options.env.GITHUB_APP_PRIVATE_KEY).toBeUndefined()
        expect(options.env.FACTORY_SELF_DEPLOY_STAGING_KEY).toBeUndefined()
        expect(options.env.UNRELATED_SECRET).toBeUndefined()
        return run(command, args, options)
      },
      SHA,
    )
    expect(calls).toContain('git checkout --detach ' + SHA)
    expect(calls).toContain('pnpm build')
  })

  it('gives the staging commands of a release check round none of the machine keys (#1756)', async () => {
    const { here, run, env } = setup()
    const seen: (string | undefined)[] = []
    await deployStaging(
      'v0.24.0',
      {
        ...env,
        FACTORY_RELEASE_CHECK_STAGING_KEY: 'lfk_round',
        FACTORY_SELF_DEPLOY_STAGING_KEY: 'lfk_gate',
      },
      here,
      async (command, args, options) => {
        seen.push(
          options.env.FACTORY_RELEASE_CHECK_STAGING_KEY,
          options.env.FACTORY_SELF_DEPLOY_STAGING_KEY,
        )
        return run(command, args, options)
      },
    )
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((value) => value === undefined)).toBe(true)
  })

  it('builds staging from a production that still holds the retired staging tokens beside its keys', async () => {
    const { here, run, env } = setup()
    const refused: string[] = []
    await deployStaging(
      'v0.24.0',
      {
        ...env,
        FACTORY_RELEASE_CHECK_STAGING_TOKEN: 'old-round',
        FACTORY_RELEASE_CHECK_STAGING_KEY: 'lfk_round',
        FACTORY_SELF_DEPLOY_STAGING_TOKEN: 'old-gate',
        FACTORY_SELF_DEPLOY_STAGING_KEY: 'lfk_gate',
      },
      here,
      async (command, args, options) => {
        // What staging's own build and server check at startup.
        try {
          retiredCredentials(options.env, () => {})
        } catch (error) {
          refused.push(`${command} ${args.join(' ')}: ${(error as Error).message}`)
        }
        return run(command, args, options)
      },
    )
    expect(refused).toEqual([])
  })

  it('fetches the tag, checks it out, installs, builds, migrates staging and restarts only staging', async () => {
    const { here, calls, run, env } = setup()
    expect((await deployStaging('v0.24.0', env, here, run)).commit).toBe(SHA)
    expect(calls).toEqual([
      'git fetch --force origin refs/tags/v0.24.0:refs/tags/v0.24.0',
      'git checkout --detach refs/tags/v0.24.0^{commit}',
      'git rev-parse HEAD',
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'pnpm db:migrate',
      LIST_WORKERS,
      WANTED,
      'systemctl --user restart loopfactory-staging.service',
    ])
  })

  it('restarts staging’s own workers, without waiting for their runs, and never a production one', async () => {
    const { here, calls, env } = setup()
    const listed = [
      'loopfactory-staging-worker@1.service loaded active running w',
      'loopfactory-staging-worker@2.service loaded failed failed w',
      'loopfactory-worker@1.service loaded active running w',
      'loopfactory-staging.service loaded active running s',
      '',
    ].join('\n')
    const run: DeployCommand = async (command, args) => {
      const call = [command, ...args].join(' ')
      calls.push(call)
      if (call === LIST_WORKERS) return listed
      return call === 'git rev-parse HEAD' ? `${SHA}\n` : ''
    }
    await deployStaging('v0.24.0', env, here, run)
    expect(calls.slice(-4)).toEqual([
      LIST_WORKERS,
      WANTED,
      'systemctl --user restart --no-block loopfactory-staging-worker@1.service loopfactory-staging-worker@2.service',
      'systemctl --user restart loopfactory-staging.service',
    ])
  })

  it('starts an enabled staging worker that systemd has not loaded', async () => {
    const { here, calls, env } = setup()
    const run: DeployCommand = async (command, args) => {
      const call = [command, ...args].join(' ')
      calls.push(call)
      if (call === LIST_WORKERS)
        return 'loopfactory-staging-worker@1.service loaded active running w\n'
      if (call === WANTED)
        return 'loopfactory-staging-worker@1.service loopfactory-staging-worker@3.service loopfactory-worker@2.service loopfactory-tunnel.service\n'
      return call === 'git rev-parse HEAD' ? `${SHA}\n` : ''
    }
    await deployStaging('v0.24.0', env, here, run)
    expect(calls).toContain(
      'systemctl --user restart --no-block loopfactory-staging-worker@1.service loopfactory-staging-worker@3.service',
    )
  })

  it('stops before restarting anything when the configured workers cannot be read', async () => {
    const { here, calls, run, env } = setup({ fails: WANTED })
    await expect(deployStaging('v0.24.0', env, here, run)).rejects.toThrow(
      'could not read the workers of loopfactory-staging.service',
    )
    expect(calls.filter((call) => call.includes(' restart '))).toEqual([])
  })

  it('names the worker template after the staging service', () => {
    expect(workerPattern('loopfactory-staging.service')).toBe(
      'loopfactory-staging-worker@*.service',
    )
    expect(workerPattern('staging')).toBe('staging-worker@*.service')
    expect(
      stagingWorkers('staging', 'staging-worker@a.service x\nother-worker@a.service x'),
    ).toEqual(['staging-worker@a.service'])
  })

  it.each([
    { local: '', expected: [undefined, undefined, undefined] },
    {
      local: 'FACTORY_SERVER_ONLY=0\nFACTORY_WORKER_ONLY=0\nFACTORY_JOBS=on\n',
      expected: ['0', '0', 'on'],
    },
  ])(
    'uses only staging’s process roles for deploy commands ($local)',
    async ({ local, expected }) => {
      const { here, run, env } = setup({ envFile: `DATABASE_URL=${STAGING_DB}\n${local}` })
      const caller = {
        ...env,
        FACTORY_SERVER_ONLY: '1',
        FACTORY_WORKER_ONLY: '1',
        FACTORY_JOBS: 'off',
      }
      await deployStaging('v1.0.0', caller, here, async (command, args, options) => {
        const { FACTORY_SERVER_ONLY, FACTORY_WORKER_ONLY, FACTORY_JOBS } = options.env
        expect([FACTORY_SERVER_ONLY, FACTORY_WORKER_ONLY, FACTORY_JOBS]).toEqual(expected)
        return run(command, args, options)
      })
      expect(caller.FACTORY_JOBS).toBe('off')
    },
  )

  it('fetches from the remote it is given', async () => {
    const { here, calls, run, env } = setup()
    await deployStaging(
      'v1.0.0',
      { ...env, FACTORY_RELEASE_CHECK_STAGING_REMOTE: 'https://github.com/o/r.git' },
      here,
      run,
    )
    expect(calls[0]).toBe(
      'git fetch --force https://github.com/o/r.git refs/tags/v1.0.0:refs/tags/v1.0.0',
    )
  })

  it.each([
    ['pnpm build', 'the build of v0.24.0 failed', 'pnpm db:migrate'],
    [
      'pnpm db:migrate',
      'the migrations of v0.24.0 failed',
      'systemctl --user restart loopfactory-staging.service',
    ],
    [
      'git fetch --force origin refs/tags/v0.24.0:refs/tags/v0.24.0',
      'could not fetch v0.24.0',
      'git checkout --detach refs/tags/v0.24.0^{commit}',
    ],
  ])('stops at a failed %s and says so', async (failing, said, never) => {
    const { here, calls, run, env } = setup({ fails: failing })
    await expect(deployStaging('v0.24.0', env, here, run)).rejects.toThrow(said)
    expect(calls).not.toContain(never)
  })

  it.each([
    ['no tag', '', {}, 'give the tag to deploy'],
    ['a tag that is an option', '--upload-pack=x', {}, 'give the tag to deploy'],
    [
      'no staging checkout',
      'v1.0.0',
      { FACTORY_RELEASE_CHECK_STAGING_DIR: '' },
      'FACTORY_RELEASE_CHECK_STAGING_DIR is not set',
    ],
    [
      'no staging service',
      'v1.0.0',
      { FACTORY_RELEASE_CHECK_STAGING_SERVICE: '' },
      'FACTORY_RELEASE_CHECK_STAGING_SERVICE is not set',
    ],
    [
      'the production unit',
      'v1.0.0',
      { FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'loopfactory.service' },
      'is a production unit',
    ],
    [
      'a production worker',
      'v1.0.0',
      { FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'loopfactory-worker@3.service' },
      'is a production unit',
    ],
  ])('changes nothing with %s', async (_case, tag, extra, said) => {
    const { here, calls, run, env } = setup()
    await expect(deployStaging(tag, { ...env, ...extra }, here, run)).rejects.toThrow(said)
    expect(calls).toEqual([])
  })

  it('changes nothing when the staging checkout is this one', async () => {
    const { staging, calls, run, env } = setup()
    await expect(deployStaging('v1.0.0', env, staging, run)).rejects.toThrow('is this checkout')
    expect(calls).toEqual([])
  })

  it('never migrates the caller’s database', async () => {
    const same = setup({ envFile: `DATABASE_URL=${CALLER_DB}\n` })
    await expect(deployStaging('v1.0.0', same.env, same.here, same.run)).rejects.toThrow(
      'the staging database is the caller',
    )
    expect(same.calls).toEqual([])

    const none = setup({ envFile: 'PORT=3100\n' })
    await expect(deployStaging('v1.0.0', none.env, none.here, none.run)).rejects.toThrow(
      'names no DATABASE_URL',
    )
    expect(none.calls).toEqual([])
  })

  it('refuses a staging checkout with no environment of its own', async () => {
    const { here, calls, run, env } = setup({ envFile: null })
    await expect(deployStaging('v1.0.0', env, here, run)).rejects.toThrow('.env.local is missing')
    expect(calls).toEqual([])
  })
})

describe('deployFromEnv', () => {
  it('deploys nothing when no staging checkout is configured', () => {
    expect(deployFromEnv({})).toBeUndefined()
    expect(deployFromEnv({ FACTORY_RELEASE_CHECK_STAGING_DIR: ' ' })).toBeUndefined()
  })
})
