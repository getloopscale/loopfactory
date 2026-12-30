import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { commit } from '../../test/diverged-repository'
import { e2bSandboxProvider } from '../factory/e2b-sandbox'
import type { IsolatedSandboxProvider } from '../factory/sandbox'
import type { EvalCase } from './cases'
import { judgeCase } from './judge-case'

// Runs the case judge on a real E2B sandbox: needs E2B_API_KEY. It proves what the unit tests cannot (#1755): that
// the Bubblewrap jail of every Vitest worker, started by a main process in no jail, the report outside its reach and the host's nonce work on the
// provider the factory evaluates with. The origin is a repository uploaded into the sandbox in place of GitHub, as
// the unit fixture substitutes a local one, so the test needs no repository of its own.
const enabled = Boolean(process.env.E2B_API_KEY)
const ORIGIN = 'https://github.com/o/r.git'

describe.skipIf(!enabled)('the case judge on a real sandbox', () => {
  const root = mkdtempSync(join(tmpdir(), 'judge-e2e-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  function repository() {
    const repo = join(root, 'origin')
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args])
    execFileSync('git', ['init', '-q', '-b', 'workspace', repo])
    const baseSha = commit(
      repo,
      {
        'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        'answer.js': 'module.exports = 0',
      },
      'base',
    )
    const mergedSha = commit(
      repo,
      {
        'answer.js': 'module.exports = 42',
        'answer.test.js': `import { test, expect } from 'vitest'
import answer from './answer.js'
test('answers', () => expect(answer).toBe(42))`,
      },
      'reference',
    )
    git('checkout', '-qb', 'candidate', baseSha)
    const sha = commit(repo, { 'answer.js': 'module.exports = 40 + 2' }, 'delivery')
    const delivery = join(root, 'delivery.bundle')
    git('bundle', 'create', delivery, 'candidate', '^' + baseSha)
    git('checkout', '-q', 'workspace')
    git('branch', '-D', 'candidate')
    const origin = execFileSync('tar', ['-czf', '-', '-C', repo, '.'], { maxBuffer: 16 << 20 })
    return { baseSha, mergedSha, sha, origin, bundle: readFileSync(delivery) }
  }

  it('passes a delivery that makes every withheld reference test pass, with the evidence of each command', async () => {
    const { baseSha, mergedSha, sha, origin, bundle } = repository()
    const e2b = e2bSandboxProvider()
    // Fetch from the uploaded repository instead of GitHub. Every other command runs as the judge wrote it.
    const sandbox: IsolatedSandboxProvider = {
      ...e2b,
      create: async (spec) => {
        const created = await e2b.create(spec)
        const { backend } = created
        await backend.uploadFile('/tmp/origin.tgz', origin)
        const unpacked = await backend.execute(
          'mkdir -p /tmp/origin && tar -xzf /tmp/origin.tgz -C /tmp/origin',
          { timeoutMs: 60_000 },
        )
        if (unpacked.exitCode !== 0) throw new Error('Could not upload the origin')
        const execute = backend.execute.bind(backend)
        backend.execute = (command, options) =>
          execute(command.replace(ORIGIN, '/tmp/origin'), options)
        return created
      },
    }
    const c: EvalCase = {
      id: 'o/r#1',
      repository: 'o/r',
      issueNumber: 1,
      title: 'Fix answer',
      body: '',
      labels: [],
      kind: 'bug',
      integrationBranch: 'workspace',
      baseSha,
      egress: [],
      original: { taskId: 1, durationMs: 1, attempts: 1, costUsd: 0, mergedSha },
      checks: [{ name: 'test', command: 'npm test' }],
    }
    expect(await judgeCase({ sandbox }, c, { sha, bundle })).toEqual({
      status: 'passed',
      reason: expect.any(String),
      evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 0 }],
    })
  })
})
