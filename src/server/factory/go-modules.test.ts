import { describe, expect, it } from 'vitest'

import { attachesGithubCredential, githubEgress, githubGate } from './credential-renewal'
import { FakeBackend, type Reply } from './fake-sandbox'
import {
  downloadPrivateGoModules,
  goWorkModules,
  PrivateGoModuleError,
  privateGoModules,
  repositoryOf,
} from './go-modules'
import type { EgressRule } from './sandbox'

const GO_MOD = `module github.com/getloopscale/loop-console

go 1.25

require (
	github.com/getloopscale/contracts v0.4.1 // the shared types
	github.com/spf13/cobra v1.8.0
	"github.com/GetLoopScale/proto/v2" v2.0.0 // indirect
)

require github.com/getloopscale/telemetry v1.0.0

// require github.com/getloopscale/commented v1.0.0

replace github.com/spf13/cobra => github.com/getloopscale/cobra v1.8.1-fork

replace github.com/getloopscale/telemetry => ../telemetry
`

describe('the private Go modules of a repository', () => {
  it('finds the private modules of go.mod and of each go.work module', () => {
    expect(privateGoModules(GO_MOD, 'getloopscale')).toEqual([
      'github.com/getloopscale/contracts',
      'github.com/GetLoopScale/proto/v2',
      'github.com/getloopscale/telemetry',
      'github.com/getloopscale/cobra',
    ])
    expect(privateGoModules(GO_MOD, 'someone-else')).toEqual([])
    expect(privateGoModules('', 'getloopscale')).toEqual([])
    expect(goWorkModules('go 1.25\n\nuse (\n\t./api // the API\n\t./cli\n)\nuse ./web\n')).toEqual([
      './api',
      './cli',
      './web',
    ])
    expect(repositoryOf('github.com/getloopscale/proto/v2')).toBe('proto')
  })
})

/** A sandbox whose firewall goes through a real gate, recording what it held when each command ran. */
function world(
  files: Record<string, string | undefined>,
  reply: (command: string) => Reply | undefined = () => undefined,
  /** The files at the integration branch's commit, by path in the repository; the checkout's when absent. */
  base: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(files).map(([path, text]) => [path.replace(/^\/w\//, ''), text]),
  ),
) {
  const egress: EgressRule[] = [githubEgress('run-token'), { domain: 'proxy.golang.org' }]
  const updates: EgressRule[][] = []
  const gate = githubGate(egress, async (rules) => void updates.push(rules()))
  const ran: { command: string; firewall: EgressRule[] | undefined }[] = []
  const backend = new FakeBackend((command) => {
    ran.push({ command, firewall: updates.at(-1) })
    const cat = /^cat '([^']+)'/.exec(command)
    if (cat) return { stdout: files[cat[1]!] ?? '' }
    const shown = /^git -C '\/w' show 'base:([^']+)'/.exec(command)
    if (shown) return { stdout: base[shown[1]!] ?? '' }
    if (command === 'command -v go') return { stdout: '/usr/local/bin/go\n' }
    return reply(command)
  })
  const minted: string[][] = []
  const deps = {
    trustedRef: 'base',
    mintRead: async (repositories: string[]) => {
      minted.push(repositories)
      return 'read-token'
    },
    online: <T>(step: () => Promise<T>, token: string) => gate.during(step, token),
  }
  return { backend, deps, ran, updates, minted }
}

describe('downloading the private Go modules during the clone', () => {
  it('runs go mod download while the gate holds the read token, and leaves the firewall bare after', async () => {
    const { backend, deps, ran, updates, minted } = world({ '/w/go.mod': GO_MOD })

    const modules = await downloadPrivateGoModules(backend, '/w', 'getloopscale', deps)

    expect(modules).toHaveLength(4)
    expect(minted).toEqual([['contracts', 'proto', 'telemetry', 'cobra']])
    const download = ran.find((r) => r.command.includes('go mod download'))
    expect(download?.command).toBe(
      "cd '/w' && GOPRIVATE='github.com/getloopscale/*' GOFLAGS=-mod=mod go mod download",
    )
    expect(download?.firewall).toEqual([githubEgress('read-token'), { domain: 'proxy.golang.org' }])
    // The credential is off once the download ends, before GOPRIVATE is written and before any agent.
    expect(attachesGithubCredential(updates.at(-1)!)).toBe(false)
    const goenv = ran.find((r) => r.command.startsWith('go env -w'))
    expect(goenv?.command).toBe("go env -w GOPRIVATE='github.com/getloopscale/*'")
    expect(attachesGithubCredential(goenv!.firewall!)).toBe(false)
    expect(ran.indexOf(goenv!)).toBeGreaterThan(ran.indexOf(download!))
  })

  it('mints no token for a private module the integration branch does not require, and names it', async () => {
    // An earlier pass of the agent wrote the branch: its go.mod must not choose what the factory reads.
    const branch = `${GO_MOD}\nrequire github.com/getloopscale/secrets v0.0.1\n`
    const { backend, deps, updates, minted } = world({ '/w/go.mod': branch }, undefined, {
      'go.mod': GO_MOD,
    })

    const error = await downloadPrivateGoModules(backend, '/w', 'getloopscale', deps).catch(
      (e: unknown) => e,
    )

    expect(error).toBeInstanceOf(PrivateGoModuleError)
    expect((error as PrivateGoModuleError).modules).toEqual(['github.com/getloopscale/secrets'])
    expect((error as Error).message).toContain(
      'the private Go module github.com/getloopscale/secrets is not required on the integration branch',
    )
    expect(minted).toEqual([])
    expect(updates).toEqual([])
    expect(backend.commands.some((c) => c.includes('go mod download'))).toBe(false)
  })

  it('takes the modules of a go.work from the integration branch, never from a directory outside the checkout', async () => {
    const { backend, deps, minted } = world(
      {
        '/w/go.work': 'go 1.25\nuse ../elsewhere\nuse /tmp/planted\nuse ./api\n',
        '/elsewhere/go.mod': 'module e\nrequire github.com/getloopscale/secrets v1.0.0\n',
        '/tmp/planted/go.mod': 'module p\nrequire github.com/getloopscale/secrets v1.0.0\n',
        '/w/api/go.mod': 'module a\nrequire github.com/getloopscale/contracts v1.0.0\n',
      },
      undefined,
      {
        'go.work': 'go 1.25\nuse ../elsewhere\nuse /tmp/planted\nuse ./api\n',
        'api/go.mod': 'module a\nrequire github.com/getloopscale/contracts v1.0.0\n',
      },
    )

    expect(await downloadPrivateGoModules(backend, '/w', 'getloopscale', deps)).toEqual([
      'github.com/getloopscale/contracts',
    ])
    expect(minted).toEqual([['contracts']])
    expect(backend.commands.some((c) => /elsewhere|planted/.test(c))).toBe(false)
  })

  it('downloads in each module go.work lists', async () => {
    const { backend, deps, ran } = world({
      '/w/go.work': 'go 1.25\nuse (\n\t./api\n\t./cli\n)\n',
      '/w/api/go.mod': 'module x\nrequire github.com/getloopscale/contracts v1.0.0\n',
      '/w/cli/go.mod': 'module y\nrequire github.com/spf13/cobra v1.8.0\n',
    })

    expect(await downloadPrivateGoModules(backend, '/w', 'getloopscale', deps)).toEqual([
      'github.com/getloopscale/contracts',
    ])
    expect(ran.filter((r) => r.command.includes('go mod download')).map((r) => r.command)).toEqual([
      "cd '/w/api' && GOPRIVATE='github.com/getloopscale/*' GOFLAGS=-mod=mod go mod download",
    ])
  })

  it('downloads each module on its own when go.work lists a directory outside the checkout', async () => {
    // getloopscale/loop-runtime: CI checks the module out next to the repository, so a sandbox's clone has no such
    // directory, and workspace mode fails every go command there before it downloads anything.
    const goWork = 'go 1.26\nuse (\n\t../loop-runtime-contracts\n\t./api\n)\n'
    const { backend, deps, ran } = world({
      '/w/go.work': goWork,
      '/w/api/go.mod': 'module x\nrequire github.com/getloopscale/contracts v1.0.0\n',
    })

    expect(await downloadPrivateGoModules(backend, '/w', 'getloopscale', deps)).toEqual([
      'github.com/getloopscale/contracts',
    ])
    expect(ran.filter((r) => r.command.includes('go mod download')).map((r) => r.command)).toEqual([
      "cd '/w/api' && GOWORK=off GOPRIVATE='github.com/getloopscale/*' GOFLAGS=-mod=mod go mod download",
    ])
  })

  it('does nothing for a repository with no private Go module', async () => {
    for (const files of [
      {},
      { '/w/go.mod': 'module x\nrequire github.com/spf13/cobra v1.8.0\n' },
    ]) {
      const { backend, deps, updates, minted } = world(files)
      expect(await downloadPrivateGoModules(backend, '/w', 'getloopscale', deps)).toEqual([])
      expect(minted).toEqual([])
      expect(updates).toEqual([])
      expect(backend.commands.some((c) => c.includes('go '))).toBe(false)
    }
  })

  it('does nothing in a sandbox without go', async () => {
    const { deps, minted } = world({})
    const backend = new FakeBackend((command) =>
      command.startsWith('cat ')
        ? { stdout: GO_MOD }
        : command === 'command -v go'
          ? { exitCode: 1 }
          : undefined,
    )
    expect(await downloadPrivateGoModules(backend, '/w', 'getloopscale', deps)).toEqual([])
    expect(minted).toEqual([])
  })

  it('names the module the App cannot read', async () => {
    const one = 'module x\nrequire github.com/getloopscale/contracts v1.0.0\n'
    const refused = world({ '/w/go.mod': one })
    refused.deps.mintRead = async () => {
      throw new Error('GitHub answered 422 minting a read token for getloopscale/contracts')
    }
    await expect(
      downloadPrivateGoModules(refused.backend, '/w', 'getloopscale', refused.deps),
    ).rejects.toThrow(
      'the GitHub App cannot read the private Go module github.com/getloopscale/contracts: GitHub answered 422',
    )
    expect(refused.updates).toEqual([])

    const failing = world({ '/w/go.mod': GO_MOD }, (command) =>
      command.includes('go mod download')
        ? {
            exitCode: 1,
            stderr:
              'go: github.com/getloopscale/contracts@v0.4.1: reading github.com/getloopscale/contracts/go.mod at revision v0.4.1: git ls-remote -q origin: exit status 128',
          }
        : undefined,
    )
    const error = await downloadPrivateGoModules(
      failing.backend,
      '/w',
      'getloopscale',
      failing.deps,
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PrivateGoModuleError)
    expect((error as PrivateGoModuleError).modules).toEqual(['github.com/getloopscale/contracts'])
    expect((error as Error).message).toContain(
      'could not download the private Go module github.com/getloopscale/contracts',
    )
    // The credential came off after the failed download, and GOPRIVATE was never written.
    expect(attachesGithubCredential(failing.updates.at(-1)!)).toBe(false)
    expect(failing.backend.commands.some((c) => c.startsWith('go env -w'))).toBe(false)
  })
})
