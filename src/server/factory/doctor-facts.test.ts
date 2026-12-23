import { describe, expect, it, vi } from 'vitest'

import { FakeGithub } from '../../test/fake-github'
import { AGENT_GUIDES, LOCKFILES, appAccessItem, branchesItem, readOf, unread } from './doctor'
import { firstFile, readAccess, readBranches, readImage } from './doctor-facts'

const reader = (readFile: (...a: unknown[]) => Promise<string | undefined>) =>
  ({ api: { readFile }, name: 'o/r', token: 't' }) as unknown as Parameters<typeof firstFile>[0]

describe('readBranches', () => {
  const source = () => ({
    api: new FakeGithub(),
    name: 'o/r',
    token: 'token-for-o/r',
    integration: 'workspace',
    config: { egress: [] },
  })
  const settings = readOf({ defaultBranch: 'trunk' })

  it('checks each branch head, including a non-main default branch', async () => {
    const input = source()
    input.api.repo(input.name).prepare().heads.set('trunk', 'abc')
    const names = ['workspace', 'develop', 'trunk']
    expect(await readBranches(input, settings)).toEqual(
      readOf({ names, release: 'trunk', missing: [] }),
    )
    expect(input.api.answered('branchHead')).toEqual(names.map((name) => [name]))
  })

  it('can check custom branches even if settings could not be read', async () => {
    const input = source()
    input.api.repo(input.name).prepare().heads.set('staging', 'abc')
    const down = unread('settings', 'unavailable')
    expect(await readBranches(input, down)).toEqual(down)
    expect(
      await readBranches(
        {
          ...input,
          integration: 'staging',
          config: { egress: [], releaseBranch: 'stable' },
        },
        down,
      ),
    ).toEqual(
      readOf({
        names: ['staging', 'develop', 'stable'],
        release: 'stable',
        missing: ['stable'],
      }),
    )
  })

  it('checks a branch shared by two roles only once', async () => {
    const input = source()
    input.api.repo(input.name).prepare()
    input.api.repo(input.name).heads.set('trunk', 'abc')
    const result = await readBranches({ ...input, integration: 'develop' }, settings)
    expect(branchesItem(input.name, result)).toMatchObject({
      status: 'blocked',
      canRepair: false,
      say: { code: 'branches_overlap' },
    })
    expect(input.api.answered('branchHead')).toEqual([['develop'], ['trunk']])
  })

  it('keeps a GitHub read error distinct from a missing branch', async () => {
    const input = source()
    input.api.fail('branchHead', new Error('unavailable'))
    expect(await readBranches(input, settings)).toMatchObject({ read: false, error: 'unavailable' })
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

  it('is not known when the read failed', async () => {
    const failing = async () => {
      throw new Error('403: forbidden')
    }
    expect(await readImage(provider(failing), 'browser')).toMatchObject({
      read: false,
      error: '403: forbidden',
    })
  })

  it('reads nothing for the default image or a provider that cannot say', async () => {
    const check = vi.fn(async () => true)
    expect(await readImage(provider(check), undefined)).toBeUndefined()
    expect(check).not.toHaveBeenCalled()
    expect(await readImage(provider(), 'browser')).toBeUndefined()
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
