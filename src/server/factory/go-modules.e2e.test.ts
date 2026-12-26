import { readFileSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createGithubApp } from '../github/app'

import { attachesGithubCredential, githubEgress, githubGate } from './credential-renewal'
import { e2bSandboxProvider } from './e2b-sandbox'
import { downloadPrivateGoModules } from './go-modules'
import { createIsolatedSandbox, imageEgress, type IsolatedSandbox } from './sandbox'

// Runs a real E2B sandbox of the `go` image (getloopscale/loopfactory#1605): needs E2B_API_KEY, the go template, the
// GitHub App (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH), a repository it is installed on (FACTORY_E2E_GO_REPOSITORY,
// owner/name) and a private module of the same owner it can read, with a version and a package of it to import
// (FACTORY_E2E_GO_MODULE=github.com/owner/contracts@v1.2.3, FACTORY_E2E_GO_PACKAGE, the module itself when absent).
const env = process.env
const [modulePath, version] = (env.FACTORY_E2E_GO_MODULE ?? '').split('@')
const repository = env.FACTORY_E2E_GO_REPOSITORY ?? ''
const ready = Boolean(
  env.E2B_API_KEY &&
  env.GITHUB_APP_ID &&
  env.GITHUB_APP_PRIVATE_KEY_PATH &&
  repository &&
  modulePath &&
  version,
)
const DIR = '/home/user/consumer'

describe.skipIf(!ready)('a Go module that requires a private one, on a real sandbox', () => {
  let sandbox: IsolatedSandbox
  const sh = (command: string, timeoutMs = 300_000) =>
    sandbox.backend.execute(command, { timeoutMs })

  beforeAll(async () => {
    sandbox = await createIsolatedSandbox(e2bSandboxProvider(), {
      timeoutMs: 20 * 60_000,
      image: 'go',
      egress: [{ domain: 'github.com' }, ...imageEgress('go')],
    })
  }, 180_000)

  afterAll(async () => {
    await sandbox?.stop()
  })

  it('downloads it during the clone step and builds with no credential on the firewall', async () => {
    const app = createGithubApp({
      appId: env.GITHUB_APP_ID!,
      privateKey: readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH!, 'utf8'),
    })
    const { token } = await app.installationToken(repository)
    const egress = [githubEgress(token), ...imageEgress('go')]
    const gate = githubGate(egress, async (rules) => sandbox.updateEgress!(rules()))
    await sandbox.updateEgress!(gate.inForce())
    const owner = repository.split('/')[0]!
    const imported = env.FACTORY_E2E_GO_PACKAGE ?? modulePath!
    await sandbox.backend.uploadFile(
      `${DIR}/go.mod`,
      `module example.com/consumer\n\ngo 1.25\n\nrequire ${modulePath} ${version}\n`,
    )
    await sandbox.backend.uploadFile(
      `${DIR}/main.go`,
      `package main\n\nimport _ "${imported}"\n\nfunc main() {}\n`,
    )
    // The committed go.mod is what decides which repositories the token may read, as the integration branch does.
    const recorded = await sh(
      `cd ${DIR} && git init -q && git add -A && git -c user.name=e2e -c user.email=e2e@example.com commit -qm base`,
    )
    expect(recorded.exitCode).toBe(0)
    // go.sum is written by the download, as GOFLAGS=-mod=mod lets it.
    const downloaded = await downloadPrivateGoModules(sandbox.backend, DIR, owner, {
      trustedRef: 'HEAD',
      mintRead: async (repositories) =>
        (await app.installationToken(repository, { read: repositories })).token,
      online: (step, read) => gate.during(step, read),
    })
    expect(downloaded).toEqual([modulePath])
    expect(attachesGithubCredential(gate.inForce())).toBe(false)

    const built = await sh(`cd ${DIR} && GOFLAGS=-mod=mod go build ./...`)
    expect(built.stderr).toBe('')
    expect(built.exitCode).toBe(0)
  }, 600_000)
})
