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
  repositoriesReason,
  servedReason,
  setupReason,
  stagingPreflight,
  type Served,
  type SetupRead,
} from './staging'
import { runGate } from './gate'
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
    now: () => t,
    sleep: async (ms: number) => void (t += ms),
    served: async () => {
      reads.push(t)
      return answers[Math.min(reads.length - 1, answers.length - 1)]
    },
  }
}

describe('stagingPreflight', () => {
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
    expect(reason).toContain('staging serves commit ab40351b0000')
    expect(c.reads.at(-1)).toBeGreaterThanOrEqual(10_000)
  })

  it('reads staging once, with no wait, when nothing deploys it', async () => {
    const c = clock([{ commit: OLD }, { commit: SHA }])
    expect(await stagingPreflight(c, ROUND)).toContain('staging serves commit')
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
    expect(reason).toBe(
      'staging could not be deployed to v0.24.0: staging was not deployed: the build of v0.24.0 failed',
    )
    expect(c.reads).toEqual([])
  })
})

const ok = (id: string, label: string) => ({ id, label, status: 'ok' as const, detail: 'Set.' })
const READY: SetupRead = {
  report: {
    ready: true,
    items: [ok('github', 'GitHub App'), ok('secret', 'Webhook secret'), ok('sandbox', 'Sandbox')],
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
    const warned: SetupRead = {
      report: {
        ready: false,
        items: [
          ok('github', 'GitHub App'),
          { ...ok('secret', 'Webhook secret'), status: 'warn' },
          ok('sandbox', 'Sandbox'),
        ],
      },
    }
    expect(setupReason(warned)).toBeUndefined()
  })

  it('names every missing prerequisite with what Setup said, and nothing else', () => {
    expect(setupReason(UNCONFIGURED)).toBe(
      'staging is not set up for a journey: ' +
        'GitHub App: GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH are not set. ' +
        'Webhook secret: GITHUB_WEBHOOK_SECRET is not set, so every delivery is refused. ' +
        'Sandbox: FACTORY_SANDBOX is docker, but the Docker daemon does not answer.',
    )
  })

  it('never takes a report without a prerequisite, or no report, for a ready staging', () => {
    expect(setupReason({ report: { ready: true, items: [ok('github', 'GitHub App')] } })).toBe(
      'staging is not set up for a journey: secret: not in the report sandbox: not in the report',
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
    const rest = [ok('secret', 'Webhook secret'), ok('sandbox', 'Sandbox')]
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
    expect(reason).toContain('GitHub App: GITHUB_APP_ID')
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
      ).toBe(`staging's Setup could not be read: ${error}`)
    }
  })

  it('reads no Setup of a staging that serves another commit', async () => {
    let reads = 0
    const reason = await stagingPreflight(
      { ...clock([{ commit: OLD }]), setup: async () => (reads++, READY) },
      ROUND,
    )
    expect(reason).toContain('staging serves commit')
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
    ).toContain('GitHub App: GITHUB_APP_ID')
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
        'It is private, so only paulo can install it: sign in to GitHub as that account first.',
    )
  })
})

describe('readSetup', () => {
  const ACCESS = { url: 'https://staging.example/panel', token: 'owner-token-secret' }
  const signIn = () =>
    new Response('{}', { headers: { 'set-cookie': 'aifactory_panel=sealed; Path=/; HttpOnly' } })
  const staging = (setup: () => Response) => {
    const asked: { url: string; cookie: string | null }[] = []
    const fetcher = (async (url: URL, init?: RequestInit) => {
      asked.push({ url: String(url), cookie: new Headers(init?.headers).get('cookie') })
      return String(url).endsWith('/login') ? signIn() : setup()
    }) as unknown as typeof fetch
    return { asked, fetcher }
  }

  it('signs in as the owner and reads the report with the session', async () => {
    const s = staging(() => new Response(JSON.stringify(UNCONFIGURED.report)))
    expect(await readSetup(ACCESS, s.fetcher)).toEqual(UNCONFIGURED)
    expect(s.asked.at(-1)).toEqual({
      url: 'https://staging.example/api/panel/setup',
      cookie: 'aifactory_panel=sealed',
    })
  })

  it('says what the panel answered to a refused sign-in or read, never the token', async () => {
    const refused = (async () => new Response('', { status: 401 })) as unknown as typeof fetch
    const read = await readSetup(ACCESS, refused)
    expect(read).toEqual({ error: 'the staging panel answered 401 to the sign-in' })
    expect(JSON.stringify(read)).not.toContain(ACCESS.token)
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
    { fullName: 'o/test-repo', reachable: true },
    { fullName: 'o/gone', reachable: false },
  ],
}

describe('repositoriesReason', () => {
  it('is nothing when a configured test repository is listed and reachable, in any case', () => {
    expect(repositoriesReason(LISTED, ['o/test-repo'])).toBeUndefined()
    expect(repositoriesReason(LISTED, ['O/Test-Repo', 'o/other'])).toBeUndefined()
  })

  it('takes any reachable repository when no test repository is configured', () => {
    expect(repositoriesReason(LISTED, [])).toBeUndefined()
  })

  it('names the test repositories when none of them is reachable', () => {
    expect(repositoriesReason(LISTED, ['o/gone', 'o/other'])).toBe(
      'staging lists none of the test repositories its GitHub App reaches: o/gone, o/other',
    )
  })

  it('refuses an empty or unreachable list, and a list that could not be read', () => {
    expect(repositoriesReason({ repositories: [] }, [])).toBe(
      'staging lists no repository its GitHub App reaches',
    )
    expect(
      repositoriesReason({ repositories: [{ fullName: 'o/gone', reachable: false }] }, []),
    ).toBe('staging lists no repository its GitHub App reaches')
    expect(repositoriesReason({ error: 'fetch failed' }, ['o/test-repo'])).toBe(
      "staging's repositories could not be read: fetch failed",
    )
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
    expect(reason).toBe(
      'staging lists none of the test repositories its GitHub App reaches: o/test-repo',
    )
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
    expect(reason).toContain('GitHub App: GITHUB_APP_ID')
    expect(reads).toBe(0)
  })
})

describe('readRepositories', () => {
  const ACCESS = { url: 'https://staging.example/panel', token: 'owner-token-secret' }
  const staging = (list: () => Response) => {
    const asked: { url: string; cookie: string | null }[] = []
    const fetcher = (async (url: URL, init?: RequestInit) => {
      asked.push({ url: String(url), cookie: new Headers(init?.headers).get('cookie') })
      return String(url).endsWith('/login')
        ? new Response('{}', { headers: { 'set-cookie': 'aifactory_panel=sealed; Path=/' } })
        : list()
    }) as unknown as typeof fetch
    return { asked, fetcher }
  }
  const view = (extra: object) =>
    new Response(
      JSON.stringify({ ...LISTED, agents: [], installations: [], error: null, ...extra }),
    )

  it('signs in as the owner and reads the list with the session', async () => {
    const s = staging(() => view({}))
    expect(await readRepositories(ACCESS, s.fetcher)).toEqual(LISTED)
    expect(s.asked.at(-1)).toEqual({
      url: 'https://staging.example/api/panel/repositories',
      cookie: 'aifactory_panel=sealed',
    })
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
    expect(read).toEqual({ error: 'the staging panel answered 401 to the sign-in' })
    expect(JSON.stringify(read)).not.toContain(ACCESS.token)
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

  it('rejects an unhealthy response even when it names the correct commit', async () => {
    expect(
      await readServed('https://s.example', answering(200, { status: 'error', commit: SHA })),
    ).toHaveProperty('error')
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
      return call === 'git rev-parse HEAD' ? `${SHA}\n` : ''
    }
    const env = {
      DATABASE_URL: CALLER_DB,
      FACTORY_RELEASE_CHECK_STAGING_DIR: staging,
      FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'aifactory-staging.service',
    }
    return { staging, here, calls, run, env }
  }

  it.each(['git fetch --force origin refs/tags/v1:refs/tags/v1', 'git rev-parse HEAD', 'moved'])(
    'keeps a gate retryable when staging cannot confirm its tag (%s)',
    async (fails) => {
      const { here, run, env, calls } = setup({ fails })
      const unexpected = async (): Promise<never> => {
        throw new Error('unexpected check')
      }
      const result = await runGate(
        {
          deploy: async () => {
            await deployStaging('v1', env, here, run, fails === 'moved' ? OLD : SHA)
          },
          health: unexpected,
          login: unexpected,
          browse: unexpected,
        },
        unexpected,
      )
      expect(result).toMatchObject({
        ok: false,
        blocked: true,
        reason: expect.stringContaining('tag'),
      })
      expect(calls).not.toContain('pnpm install --frozen-lockfile')
    },
  )

  it('checks a gate pin before installing and verifies migrations before restart', async () => {
    const { here, run, env, calls } = setup()
    await expect(deployStaging('v1', env, here, run, 'different')).rejects.toThrow('moved')
    expect(calls).not.toContain('pnpm install --frozen-lockfile')
    await deployStaging('v1', env, here, run, SHA)
    expect(calls.slice(-3)).toEqual([
      'pnpm db:migrate',
      'pnpm db:check',
      'systemctl --user restart aifactory-staging.service',
    ])
  })
  it('never restarts when the gate migration check fails', async () => {
    const { here, run, env, calls } = setup({ fails: 'pnpm db:check' })
    await expect(deployStaging('v1', env, here, run, SHA)).rejects.toThrow('incomplete')
    expect(calls.at(-1)).toBe('pnpm db:check')
  })

  it('fetches the tag, checks it out, installs, builds, migrates staging and restarts only staging', async () => {
    const { here, calls, run, env } = setup()
    expect(await deployStaging('v0.24.0', env, here, run)).toBe(SHA)
    expect(calls).toEqual([
      'git fetch --force origin refs/tags/v0.24.0:refs/tags/v0.24.0',
      'git checkout --detach refs/tags/v0.24.0^{commit}',
      'git rev-parse HEAD',
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'pnpm db:migrate',
      'systemctl --user restart aifactory-staging.service',
    ])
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
      'systemctl --user restart aifactory-staging.service',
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
      { FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'aifactory.service' },
      'is a production unit',
    ],
    [
      'a production worker',
      'v1.0.0',
      { FACTORY_RELEASE_CHECK_STAGING_SERVICE: 'aifactory-worker@3.service' },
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

  it.each([true, false])(
    'deploys with an unavailable peer using its independent database identity (gate %s)',
    async (gate) => {
      const { here, run, env, calls } = setup()
      const peer = join(here, 'offline')
      const key = gate ? 'FACTORY_RELEASE_CHECK_STAGING_DATABASE' : 'FACTORY_GATE_DATABASE'
      const deploy = (database: string) =>
        deployStaging(
          'v1',
          { ...env, FACTORY_GATE_DIR: peer, [key]: database },
          here,
          run,
          gate ? SHA : undefined,
          gate ? peer : undefined,
        )
      await expect(deploy(STAGING_DB)).rejects.toThrow(/database/)
      expect(calls).toEqual([])
      await expect(deploy('postgres://localhost/other')).resolves.toBe(SHA)
    },
  )
  it.each([true, false])(
    'uses the pinned database when the peer configuration is incomplete (gate %s)',
    async (gate) => {
      const { here, run, env } = setup()
      const other = 'postgres://localhost/other'
      const deploy = () =>
        deployStaging(
          'v1',
          {
            ...env,
            FACTORY_GATE_DIR: here,
            FACTORY_GATE_DATABASE: gate ? STAGING_DB : other,
            FACTORY_RELEASE_CHECK_STAGING_DATABASE: gate ? other : STAGING_DB,
          },
          here,
          run,
          gate ? SHA : undefined,
          gate ? here : undefined,
        )
      for (const config of ['PORT=3100', 'DATABASE_URL=bad']) {
        writeFileSync(join(here, '.env.local'), config)
        await expect(deploy()).resolves.toBe(SHA)
      }
      writeFileSync(join(here, '.env.local'), 'DATABASE_URL=' + STAGING_DB)
      await expect(deploy()).rejects.toThrow(/share a database/)
    },
  )
  it('checks the peer staging database again before running either deployment', async () => {
    const { here, run, env, calls } = setup()
    writeFileSync(
      join(here, '.env.local'),
      'DATABASE_URL=postgres://user@127.0.0.1:54329/%73taging',
    )
    await expect(
      deployStaging('v1', { ...env, FACTORY_GATE_DIR: here }, here, run),
    ).rejects.toThrow('share a database')
    await expect(deployStaging('v1', env, here, run, SHA, here)).rejects.toThrow('share a database')
    expect(calls).toEqual([])
  })
  it.each([
    '127.1',
    '127.0.1',
    '2130706433',
    '0177.0.0.1',
    '0x7f000001',
    '[::ffff:7f00:1]',
    'localhost.',
  ])('rejects production and peer aliases at %s before any command', async (host) => {
    const { here, run, env, calls } = setup()
    const DATABASE_URL = `postgres://other@${host}:54329/staging`
    await expect(deployStaging('v1', { ...env, DATABASE_URL }, here, run)).rejects.toThrow(
      'database',
    )
    writeFileSync(join(here, '.env.local'), 'DATABASE_URL=' + DATABASE_URL)
    await expect(deployStaging('v1', env, here, run, SHA, here)).rejects.toThrow('database')
    await expect(
      deployStaging('v1', { ...env, FACTORY_GATE_DIR: here }, here, run),
    ).rejects.toThrow('database')
    expect(calls).toEqual([])
  })
  it.each(['0:54329', '[::]:54329', 'localhost:0'])(
    'rejects an ambiguous database endpoint %s before any command',
    async (address) => {
      const { here, run, env, calls } = setup()
      await expect(
        deployStaging(
          'v1',
          { ...env, DATABASE_URL: 'postgres://user@' + address + '/staging' },
          here,
          run,
        ),
      ).rejects.toThrow('ambiguous staging database')
      expect(calls).toEqual([])
    },
  )
  it('never migrates the caller’s database', async () => {
    const encoded = setup({ envFile: 'DATABASE_URL=postgres://other@127.0.0.1:54329/%66actory' })
    await expect(deployStaging('v1.0.0', encoded.env, encoded.here, encoded.run)).rejects.toThrow(
      'the staging database is the caller',
    )
    expect(encoded.calls).toEqual([])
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
