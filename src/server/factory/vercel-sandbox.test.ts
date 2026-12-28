import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { saveKey } from './provider-keys'
import { APIError, Sandbox, Snapshot } from '@vercel/sandbox'
import { describe, expect, it, vi } from 'vitest'

import {
  networkPolicyFor,
  snapshotGone,
  vercelCredentials,
  vercelSandboxProvider,
} from './vercel-sandbox'

describe('networkPolicyFor', () => {
  it('lists exactly the destinations of the spec, with credentials only where given', () => {
    const policy = networkPolicyFor({
      timeoutMs: 1,
      egress: [
        { domain: 'github.com', headers: { authorization: 'Basic abc' } },
        { domain: 'registry.npmjs.org' },
      ],
    })

    expect(policy).toEqual({
      allow: {
        'github.com': [{ transform: [{ headers: { authorization: 'Basic abc' } }] }],
        'registry.npmjs.org': [],
      },
    })
  })

  it('never adds a catch-all', () => {
    const policy = networkPolicyFor({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })
    expect(Object.keys((policy as { allow: object }).allow)).not.toContain('*')
  })
})

describe('vercelCredentials', () => {
  it('uses the access token only when team and project come with it', () => {
    expect(
      vercelCredentials({ VERCEL_TOKEN: 't', VERCEL_TEAM_ID: 'team', VERCEL_PROJECT_ID: 'prj' }),
    ).toEqual({ token: 't', teamId: 'team', projectId: 'prj' })
    expect(vercelCredentials({ VERCEL_TOKEN: 't' })).toBeUndefined()
    expect(vercelCredentials({ VERCEL_OIDC_TOKEN: 'oidc' })).toBeUndefined()
  })
})

describe('vercelSandboxProvider', () => {
  it('refuses an image it cannot preinstall, without creating a sandbox', async () => {
    const create = vi.spyOn(Sandbox, 'create')
    for (const image of ['browser', 'go'] as const) {
      await expect(
        vercelSandboxProvider().create({ timeoutMs: 1, egress: [{ domain: 'github.com' }], image }),
      ).rejects.toThrow(`no "${image}" image`)
    }
    expect(create).not.toHaveBeenCalled()
    create.mockRestore()
  })

  it('creates a sandbox that does not snapshot its disk when it stops', async () => {
    const create = vi
      .spyOn(Sandbox, 'create')
      .mockResolvedValue({ stop: async () => {} } as unknown as Awaited<
        ReturnType<typeof Sandbox.create>
      >)

    await vercelSandboxProvider().create({ timeoutMs: 1, egress: [{ domain: 'github.com' }] })

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ persistent: false }))
    create.mockRestore()
  })

  it('renews the credentials of a running sandbox through its network policy', async () => {
    const updateNetworkPolicy = vi.fn(async () => ({}))
    const create = vi
      .spyOn(Sandbox, 'create')
      .mockResolvedValue({ stop: async () => {}, updateNetworkPolicy } as unknown as Awaited<
        ReturnType<typeof Sandbox.create>
      >)
    const sandbox = await vercelSandboxProvider().create({
      timeoutMs: 1,
      egress: [{ domain: 'github.com', headers: { authorization: 'Basic FIRST' } }],
    })

    await sandbox.updateEgress!([
      { domain: 'github.com', headers: { authorization: 'Basic RENEWED' } },
    ])

    expect(updateNetworkPolicy).toHaveBeenCalledWith({
      allow: { 'github.com': [{ transform: [{ headers: { authorization: 'Basic RENEWED' } }] }] },
    })
    create.mockRestore()
  })

  it('refuses new egress rules that would leave a running sandbox without a policy', async () => {
    const updateNetworkPolicy = vi.fn(async () => ({}))
    const create = vi
      .spyOn(Sandbox, 'create')
      .mockResolvedValue({ stop: async () => {}, updateNetworkPolicy } as unknown as Awaited<
        ReturnType<typeof Sandbox.create>
      >)
    const sandbox = await vercelSandboxProvider().create({
      timeoutMs: 1,
      egress: [{ domain: 'github.com' }],
    })

    await expect(sandbox.updateEgress!([])).rejects.toThrow(/refusing to run without isolation/)
    expect(updateNetworkPolicy).not.toHaveBeenCalled()
    create.mockRestore()
  })
})

describe('the delete of a snapshot', () => {
  const refused = (status: number) => new APIError(new Response(null, { status }))

  it('tells a snapshot that does not exist from any other refusal', () => {
    expect(snapshotGone(refused(404))).toBe(true)
    expect(snapshotGone(refused(500))).toBe(false)
    expect(snapshotGone(refused(403))).toBe(false)
    expect(snapshotGone(new Error('404'))).toBe(false)
  })

  it('takes a snapshot that no longer exists as deleted, and passes any other failure on', async () => {
    const get = vi.spyOn(Snapshot, 'get').mockRejectedValueOnce(refused(404))
    await expect(vercelSandboxProvider().deleteSnapshot!('snap-gone')).resolves.toBeUndefined()

    get.mockRejectedValueOnce(refused(500))
    await expect(vercelSandboxProvider().deleteSnapshot!('snap-x')).rejects.toBeInstanceOf(APIError)

    const remove = vi.fn(async () => {
      throw refused(404)
    })
    get.mockResolvedValueOnce({ delete: remove } as unknown as Snapshot)
    await expect(vercelSandboxProvider().deleteSnapshot!('snap-raced')).resolves.toBeUndefined()
    expect(remove).toHaveBeenCalledOnce()
    get.mockRestore()
  })
})

it('uses the replacement token with the configured Vercel project on the next sandbox', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vercel-keys-'))
  vi.stubEnv('FACTORY_PROVIDER_KEYS_DIR', dir)
  vi.stubEnv('VERCEL_PROJECT_ID', 'project')
  vi.stubEnv('VERCEL_TEAM_ID', 'team')
  vi.stubEnv('VERCEL_TOKEN', 'original')
  const provider = vercelSandboxProvider()
  const create = vi.spyOn(Sandbox, 'create').mockResolvedValue({} as never)
  const spec = { timeoutMs: 1, egress: [{ domain: 'github.com' }] }
  try {
    await provider.create(spec)
    saveKey('vercel', 'replacement')
    await provider.create(spec)
    expect(create.mock.calls[0][0]).toMatchObject({ token: 'original' })
    expect(create.mock.calls[1][0]).toMatchObject({
      token: 'replacement',
      teamId: 'team',
      projectId: 'project',
    })
  } finally {
    create.mockRestore()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
  }
})
