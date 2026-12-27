import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { GO_PROXY, GO_PROXY_FALLBACK, GO_SUMDB, SANDBOX_TOOLCHAIN } from './sandbox-toolchain'

const goDockerfile = readFileSync(resolve('ops/sandbox/Dockerfile.go'), 'utf8')
const arg = (name: string) => new RegExp(`^ARG ${name}=(.+)$`, 'm').exec(goDockerfile)?.[1]

describe('the go image', () => {
  it('installs the versions sandbox-toolchain.ts names', () => {
    expect(arg('GO_VERSION')).toBe(SANDBOX_TOOLCHAIN.go)
    expect(arg('TASK_VERSION')).toBe(SANDBOX_TOOLCHAIN.task)
    expect(arg('GOLANGCI_LINT_VERSION')).toBe(SANDBOX_TOOLCHAIN.golangciLint)
    expect(arg('HELM_VERSION')).toBe(SANDBOX_TOOLCHAIN.helm)
  })

  it('fetches modules only through the proxy and checks them against the checksum database', () => {
    // `|` moves to the next proxy after any error, such as the redirect to storage.googleapis.com the allowlist
    // refuses; `,` would move on only after a 404 or 410.
    expect(goDockerfile).toContain(`GOPROXY='https://${GO_PROXY}|https://${GO_PROXY_FALLBACK}' `)
    expect(goDockerfile).not.toMatch(/GOPROXY=\S*direct/)
    expect(goDockerfile).toContain(`GOSUMDB=${GO_SUMDB}`)
    expect(goDockerfile).toContain('GOTOOLCHAIN=auto')
    expect(goDockerfile).toContain('GOMODCACHE=/cache/go/mod')
  })

  it('checks the helm archive against its SHA-256 before it installs it', () => {
    // getloopscale/loop-runtime's tests run helm, and a sandbox cannot download it: get.helm.sh is not allowlisted.
    expect(goDockerfile).toMatch(/sha256sum -c/)
    expect(goDockerfile).toContain('helm version --short')
  })

  it('is built on the default image', () => {
    expect(goDockerfile).toMatch(/^ARG BASE=/m)
    expect(goDockerfile).toMatch(/^FROM \$\{BASE\}$/m)
  })
})
