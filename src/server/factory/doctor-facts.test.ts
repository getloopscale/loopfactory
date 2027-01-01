import { describe, expect, it, vi } from 'vitest'

import { FakeGithub } from '../../test/fake-github'

import { AGENT_GUIDES, LOCKFILES, appAccessItem, readOf, unread } from './doctor'
import {
  firstFile,
  readAccess,
  readBranches,
  readCodebase,
  readImage,
  readMergeQueues,
  readSecurityPass,
} from './doctor-facts'

const reader = (readFile: (...a: unknown[]) => Promise<string | undefined>) =>
  ({ api: { readFile }, name: 'o/r', token: 't' }) as unknown as Parameters<typeof firstFile>[0]

it('reports when the latest security pass could not be read', async () => {
  const db = {
    select: () => {
      throw new Error('database down')
    },
  } as unknown as Parameters<typeof readSecurityPass>[0]
  expect(await readSecurityPass(db, 'o/r')).toMatchObject({
    read: false,
    error: 'database down',
    what: { code: 'security_pass', values: { repo: 'o/r' } },
  })
})

describe('readMergeQueues (#1552)', () => {
  it('reads the merge queue of the integration and the pre-release branch', async () => {
    const api = new FakeGithub()
    api.repo('o/r').prepare().mergeQueues.set('develop', 'REBASE')
    expect(
      await readMergeQueues({ api, name: 'o/r', token: 't', integration: 'workspace' }),
    ).toEqual(
      readOf({
        integration: 'workspace',
        preRelease: 'develop',
        queued: [{ branch: 'develop', mergeMethod: 'REBASE' }],
      }),
    )
    expect(api.callsTo('mergeQueue').map(([branch]) => branch)).toEqual(['workspace', 'develop'])
  })

  it('reads a branch once when the integration branch is the pre-release branch', async () => {
    const api = new FakeGithub()
    api.repo('o/r').prepare()
    expect(await readMergeQueues({ api, name: 'o/r', token: 't', integration: 'develop' })).toEqual(
      readOf({ integration: 'develop', preRelease: 'develop', queued: [] }),
    )
    expect(api.callsTo('mergeQueue')).toHaveLength(1)
  })

  it('is not read when the rulesets could not be read, never fine', async () => {
    const api = new FakeGithub()
    api.repo('o/r').prepare()
    api.fail('mergeQueue', new Error('GitHub answered 502 reading the rules'))
    expect(
      await readMergeQueues({ api, name: 'o/r', token: 't', integration: 'workspace' }),
    ).toMatchObject({
      read: false,
      error: 'GitHub answered 502 reading the rules',
      what: { code: 'merge_queue', values: { repo: 'o/r', branches: 'workspace, develop' } },
    })
  })
})

describe('readBranches', () => {
  const settings = readOf({ defaultBranch: 'trunk' })
  const unavailable = unread('reading settings', 'GitHub answered 502')
  const source = (branchHead: Parameters<typeof readBranches>[0]['api']['branchHead']) => ({
    api: { branchHead },
    name: 'o/r',
    token: 't',
    integration: 'workspace',
    config: { egress: [] },
  })

  it('checks all three heads using the repository default for release', async () => {
    const head = vi.fn(async (_repo: string, _token: string, branch: string) =>
      branch === 'trunk' ? undefined : 'sha',
    )
    expect(await readBranches(source(head), settings)).toEqual(
      readOf({
        names: { integration: 'workspace', preRelease: 'develop', release: 'trunk' },
        missing: ['trunk'],
      }),
    )
    expect(head.mock.calls.map((call) => call[2])).toEqual(['workspace', 'develop', 'trunk'])
  })

  it('checks configured names even when settings are unavailable', async () => {
    const head = vi.fn(async () => 'sha')
    const custom = {
      ...source(head),
      integration: 'staging',
      config: { egress: [], releaseBranch: 'stable' },
    }
    expect(await readBranches(custom, unavailable)).toEqual(
      readOf({
        names: { integration: 'staging', preRelease: 'develop', release: 'stable' },
        missing: [],
      }),
    )
    expect(head).toHaveBeenCalledWith('o/r', 't', 'staging')
    expect(head).toHaveBeenCalledWith('o/r', 't', 'stable')
  })

  it('keeps an unavailable default or failed head read unknown', async () => {
    const reader = source(async (_repo, _token, branch) => {
      if (branch === 'trunk') throw new Error('GitHub answered 502')
      return 'sha'
    })
    expect(await readBranches(reader, unavailable)).toEqual(unavailable)
    expect(await readBranches(reader, settings)).toMatchObject({
      read: false,
      error: 'GitHub answered 502',
      what: { code: 'branches' },
    })
  })
})

describe('firstFile', () => {
  it('finds the first path that exists, on the given ref', async () => {
    const readFile = vi.fn(async (_n, _t, path) => (path === 'CLAUDE.md' ? 'x' : undefined))
    expect(await firstFile(reader(readFile), AGENT_GUIDES, 'workspace')).toEqual({
      read: true,
      value: 'CLAUDE.md',
    })
    expect(readFile).toHaveBeenCalledWith('o/r', 't', 'AGENTS.md', 'workspace')
  })

  it('is not found when no path exists', async () => {
    const found = await firstFile(
      reader(async () => undefined),
      LOCKFILES,
      'workspace',
    )
    expect(found).toEqual({ read: true, value: undefined })
  })

  it('names the path and ref of a read that failed, unless another path was found', async () => {
    const failing = async (_n: unknown, _t: unknown, path: unknown) => {
      if (path === 'pnpm-lock.yaml') throw new Error('GitHub answered 502')
      return path === 'yarn.lock' ? 'x' : undefined
    }
    expect(await firstFile(reader(failing), LOCKFILES, 'workspace')).toEqual({
      read: true,
      value: 'yarn.lock',
    })
    const missing = await firstFile(reader(failing), LOCKFILES.slice(0, 2), 'workspace')
    expect(missing).toMatchObject({ read: false, error: 'GitHub answered 502' })
    expect(missing).toMatchObject({ tried: expect.stringContaining('pnpm-lock.yaml on workspace') })
  })
})

describe('readImage', () => {
  const provider = (imageAvailable?: () => Promise<boolean>) =>
    ({ name: 'e2b', imageAvailable }) as unknown as Parameters<typeof readImage>[0]

  it('reads whether the provider has the template of the browser image', async () => {
    expect(
      await readImage(
        provider(async () => true),
        'browser',
      ),
    ).toEqual({
      read: true,
      value: { name: 'browser', provider: 'e2b', available: true },
    })
    expect(
      await readImage(
        provider(async () => false),
        'browser',
      ),
    ).toMatchObject({
      read: true,
      value: { available: false },
    })
  })

  it('reads whether the provider has the template of the go image', async () => {
    const check = vi.fn(async () => true)
    expect(await readImage(provider(check), 'go')).toEqual({
      read: true,
      value: { name: 'go', provider: 'e2b', available: true },
    })
    expect(check).toHaveBeenCalledWith('go')
  })

  it('reads whether the provider has the template of the default image (#2032)', async () => {
    const check = vi.fn(async () => false)
    expect(await readImage(provider(check), 'default')).toEqual({
      read: true,
      value: { name: 'default', provider: 'e2b', available: false },
    })
    expect(await readImage(provider(check), undefined)).toEqual({
      read: true,
      value: { name: 'default', provider: 'e2b', available: false },
    })
    expect(check).toHaveBeenCalledTimes(2)
    expect(check).toHaveBeenCalledWith('default')
  })

  it('is not known when the read failed', async () => {
    const failing = async () => {
      throw new Error('403: forbidden')
    }
    expect(await readImage(provider(failing), 'browser')).toMatchObject({
      read: false,
      error: '403: forbidden',
    })
  })

  it('reads nothing from a provider that cannot say', async () => {
    expect(await readImage(provider(), 'browser')).toBeUndefined()
    expect(await readImage(provider(), 'default')).toBeUndefined()
    expect(await readImage(undefined, 'browser')).toBeUndefined()
  })
})

describe('readAccess', () => {
  const access = (granted: Record<string, string>) => ({
    installationPermissions: async () => granted,
  })

  it('needs the read of commit statuses, which the recent checks are read with', async () => {
    const facts = await readAccess(access({}) as never, 'o/r')
    expect(facts.needed).toMatchObject({ statuses: 'read', checks: 'write' })
  })

  it('names statuses as missing for an installation that lacks it', async () => {
    const facts = await readAccess(
      access({
        contents: 'write',
        pull_requests: 'write',
        issues: 'write',
        checks: 'write',
        workflows: 'write',
        actions: 'write',
      }) as never,
      'o/r',
    )
    const item = appAccessItem('o/r', { read: true, value: facts })
    expect(item.status).not.toBe('ok')
    expect(item.cause).toContain('lacks statuses: read.')
  })
})

describe('readCodebase', () => {
  const codebase = (files: Record<string, string>, sandboxImage?: 'go', fails?: string) =>
    readCodebase({
      api: {
        readFile: async (_name: string, _token: string, path: string) => {
          if (path === fails) throw new Error('GitHub answered 502')
          return files[path]
        },
      },
      name: 'o/r',
      token: 't',
      integration: 'workspace',
      config: { egress: [], ...(sandboxImage ? { sandboxImage } : {}) },
    } as unknown as Parameters<typeof readCodebase>[0])

  it('finds the Go manifest, go.work before go.mod, and the image the repository chose', async () => {
    const both = await codebase({ 'go.work': 'go 1.25', 'go.mod': 'module x' }, 'go')
    expect(both.goModule).toEqual(readOf('go.work'))
    expect(both.image).toBe('go')
    const mod = await codebase({ 'go.mod': 'module x' })
    expect(mod.goModule).toEqual(readOf('go.mod'))
    expect(mod.image).toBe('default')
    expect((await codebase({ 'package.json': '{}' })).goModule).toEqual(readOf(undefined))
  })

  it('says the Go manifest was not read when GitHub failed', async () => {
    const failed = await codebase({}, undefined, 'go.work')
    expect(failed.goModule).toMatchObject({
      read: false,
      tried: expect.stringContaining('go.work on workspace'),
    })
  })
})
