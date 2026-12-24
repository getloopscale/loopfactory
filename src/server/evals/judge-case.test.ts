import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { commit } from '../../test/diverged-repository'
import { FakeSandbox } from '../factory/fake-sandbox'
import type { EvalCase } from './cases'
import { judgeCase } from './judge-case'

const example: EvalCase = {
  id: 'o/r#1',
  repository: 'o/r',
  issueNumber: 1,
  title: 'Fix answer',
  body: '',
  labels: [],
  kind: 'bug',
  integrationBranch: 'workspace',
  baseSha: 'a'.repeat(40),
  egress: [],
  original: { taskId: 1, durationMs: 1, attempts: 1, costUsd: 0, mergedSha: 'b'.repeat(40) },
  checks: [{ name: 'test', command: 'npm test' }],
}
const delivery = { sha: 'c'.repeat(40), bundle: Buffer.from('bundle') }
const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Files = Record<string, string>
const fix = { 'answer.js': 'module.exports = 42' }
const withheld = { 'answer.test.js': 'if (require("./answer") !== 42) process.exit(7)' }

// Only test-owned fixtures run locally. Substitute a temporary origin and sandbox filesystem
// while exercising the same uploaded preparation script and binary Git bundle as the judge.
function fixture(
  changes: Files,
  candidate: Files,
  command: string | string[] = 'npm test',
  beforeDelivery?: (repo: string) => void,
  beforeBase?: (repo: string) => void,
  tests: Files = withheld,
  removeFromReference?: string,
) {
  const root = mkdtempSync(join(tmpdir(), 'judge-'))
  roots.push(root)
  const repo = join(root, 'origin')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root })
  git('init', '-q', '-b', 'workspace', repo)
  beforeBase?.(repo)
  const baseSha = commit(
    repo,
    {
      'package.json': JSON.stringify({ scripts: { test: 'node runner.js' } }),
      'runner.js': 'require("./bootstrap"); require("./answer.test")',
      'vitest.config.ts': 'export default { test: { setupFiles: ["./bootstrap.js"] } }',
      'bootstrap.js': '// trusted',
      'answer.js': 'module.exports = 0',
    },
    'base',
  )
  if (removeFromReference) rmSync(join(repo, removeFromReference), { recursive: true })
  const mergedSha = commit(repo, { ...tests, ...changes }, 'reference')
  git('-C', repo, 'checkout', '-qb', 'candidate', baseSha)
  beforeDelivery?.(repo)
  const sha = commit(repo, candidate, 'delivery')
  const bundle = join(root, 'candidate.bundle')
  git('-C', repo, 'bundle', 'create', bundle, 'candidate', '^' + baseSha)
  git('-C', repo, 'checkout', '-q', 'workspace')
  git('-C', repo, 'branch', '-D', 'candidate')
  const sandbox: FakeSandbox = new FakeSandbox((cmd) => {
    if (cmd.includes('prepare.cjs'))
      for (const [path, data] of sandbox.backend.binary) {
        writeFileSync(path.replace('/tmp/', root + '/'), data)
      }
    const local = cmd
      .replaceAll('/tmp/judge-work', join(root, 'judge-work'))
      .replace('https://github.com/o/r.git', repo)
    const result = spawnSync('sh', ['-c', local], { cwd: root, encoding: 'utf8', timeout: 15_000 })
    return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
  })
  const c = {
    ...example,
    baseSha,
    original: { ...example.original, mergedSha },
    checks: [command].flat().map((command) => ({ name: command, command })),
  }
  return { sandbox, run: () => judgeCase({ sandbox }, c, { sha, bundle: readFileSync(bundle) }) }
}

describe('judgeCase', () => {
  it.each([
    ['withheld test', 'answer.test.js', 'process.exit(0)'],
    ['test script', 'package.json', '{"scripts":{"test":"exit 0"}}'],
    ['Vitest setup file', 'bootstrap.js', 'process.exit(0)'],
    ['runner script', 'runner.js', 'process.exit(0)'],
  ])('ignores a delivery rewriting the %s', async (_, path, content) => {
    const { run, sandbox } = fixture(fix, { [path]: content })
    expect(await run()).toMatchObject({ status: 'failed', command: 'npm test', exitCode: 7 })
    expect(sandbox.stopped).toBe(1)
  })

  it('shows only the judged tree against both origin/workspace and HEAD~1', async () => {
    const { run } = fixture(fix, { ...fix, 'extra.js': 'ignored', 'answer.test.js': 'ignored' }, [
      'test "$(git rev-parse origin/workspace)" = "$(git rev-parse HEAD~1)"',
      ...['origin/workspace', 'HEAD~1'].map(
        (ref) =>
          `test "$(git diff --name-only ${ref} HEAD)" = "$(printf 'answer.js\\nanswer.test.js')"`,
      ),
      'git diff --exit-code HEAD && git show HEAD:answer.js | grep -q 42 && node answer.test.js',
    ])
    expect(await run()).toEqual({ status: 'passed' })
  })

  it.each([
    ['src/widget.js/index.js', 'src/widget.js'],
    ['src/widget.js', 'src/widget.js/index.test.js'],
  ])('replaces %s with %s without disturbing siblings', async (oldPath, newPath) => {
    const root = 'src/widget.js'
    const { run } = fixture(
      { [newPath]: 'reference' },
      { [newPath]: 'delivered' },
      [
        `grep -qx ${newPath.endsWith('.test.js') ? 'reference' : 'delivered'} ${newPath}`,
        'grep -qx preserved src/widget.js.bak && git diff --exit-code HEAD',
      ],
      (repo) => rmSync(join(repo, root), { recursive: true }),
      (repo) => {
        mkdirSync(join(repo, oldPath === root ? 'src' : root), { recursive: true })
        writeFileSync(join(repo, oldPath), 'original')
        writeFileSync(join(repo, 'src/widget.js.bak'), 'preserved')
      },
      withheld,
      root,
    )
    expect(await run()).toEqual({ status: 'passed' })
  })

  it('stops before checks when a delivered file would displace a withheld test', async () => {
    const { run, sandbox } = fixture(
      { 'answer.js/index.test.js': 'trusted' },
      fix,
      'true',
      undefined,
      undefined,
      withheld,
      'answer.js',
    )
    expect(await run()).toMatchObject({ status: 'failed' })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('passes a correct source-only change', async () => {
    expect(await fixture(fix, fix).run()).toEqual({ status: 'passed' })
  })

  it.each([
    'pnpm-lock.yaml',
    'package.json',
    'Cargo.toml',
    'new file',
    'test/helper.ts',
    'src/myConfig.ts',
    'src/setup.js',
    'bootstrap.js',
    'runner.js',
  ])('leaves a reference change to %s unmeasured before checks', async (path) => {
    const { run, sandbox } = fixture({ [path]: 'changed' }, fix)
    expect(await run()).toEqual({ status: 'unmeasured', reason: expect.stringContaining(path) })
    expect(sandbox.backend.commands).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })

  it.each([
    ['vitest.config.ts', 'bootstrap.js'],
    ['package.json', 'runner.js'],
  ])('refuses symlinked reference %s before executing checks', async (path, named) => {
    const change = { [named]: 'process.exit(0)' }
    const { run, sandbox } = fixture(change, change, 'true', undefined, (repo) =>
      symlinkSync('settings.ts', join(repo, path)),
    )
    expect(await run()).toEqual({ status: 'unmeasured', reason: expect.stringContaining(path) })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('ignores an unrelated delivered name containing invalid UTF-8', async () => {
    const { run } = fixture(fix, fix, 'node answer.test.js', (repo) => {
      writeFileSync(Buffer.concat([Buffer.from(repo + '/'), Buffer.from([0xff])]), 'ignored')
    })
    expect(await run()).toEqual({ status: 'passed' })
  })

  it('preserves a leading BOM in the first changed path and ignores its unprefixed sibling', async () => {
    const path = '\uFEFFanswer.js'
    const { run } = fixture(
      { [path]: 'reference' },
      { [path]: 'correct', 'answer.js': 'wrong' },
      `grep -qx correct "${path}" && grep -q "exports = 0" answer.js`,
      undefined,
      undefined,
      {},
    )
    expect(await run()).toEqual({ status: 'passed' })
  })

  it('fails before checks when a required trusted path is invalid UTF-8', async () => {
    const { run, sandbox } = fixture(fix, fix, 'true', undefined, (repo) => {
      writeFileSync(Buffer.concat([Buffer.from(repo + '/'), Buffer.from([0xff])]), 'trusted')
    })
    expect(await run()).toMatchObject({ status: 'failed' })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('reads an exact source path with spaces', async () => {
    const files = { 'new file.js': 'correct' }
    expect(await fixture(files, files, 'grep -qx correct "new file.js"').run()).toEqual({
      status: 'passed',
    })
  })

  it('treats a directory at the requested file as absent without copying descendants', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => ['new file.js/' + i, 'extra']),
    )
    expect(
      await fixture({ 'new file.js': 'correct' }, files, 'test ! -e "new file.js"').run(),
    ).toEqual({ status: 'passed' })
  })

  it('removes the base copy when the delivered file is missing', async () => {
    const { run } = fixture(
      fix,
      { 'extra.js': 'extra' },
      'test ! -e answer.js && test ! -e extra.js',
      (repo) => rmSync(join(repo, 'answer.js')),
    )
    expect(await run()).toEqual({ status: 'passed' })
  })

  it('shares state across passing commands and ignores their output', async () => {
    const { run, sandbox } = fixture(fix, fix, [
      'echo failed > state && cat state',
      'grep -qx failed state',
    ])
    expect(await run()).toEqual({ status: 'passed' })
    expect(sandbox.specs).toHaveLength(1)
    expect(sandbox.backend.commands).toHaveLength(3)
    expect(sandbox.stopped).toBe(1)
  })

  it('fails when the delivered source requires an unavailable dependency', async () => {
    const { run } = fixture(fix, { 'answer.js': 'require("./missing")' }, 'node answer.test.js')
    expect(await run()).toMatchObject({
      status: 'failed',
      command: 'node answer.test.js',
      exitCode: 1,
    })
  })

  it('fails closed on an overlaid symlink', async () => {
    const { run, sandbox } = fixture(fix, {}, 'true', (repo) => {
      rmSync(join(repo, 'answer.js'))
      symlinkSync('runner.js', join(repo, 'answer.js'))
    })
    expect(await run()).toMatchObject({ status: 'failed' })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('does not start a sandbox for a sentinel reference or empty checks', async () => {
    const sandbox = new FakeSandbox()
    const original = { ...example.original, mergedSha: '0'.repeat(40) }
    expect(await judgeCase({ sandbox }, { ...example, original }, delivery)).toMatchObject({
      status: 'unmeasured',
      reason: expect.stringContaining('reference'),
    })
    expect(await judgeCase({ sandbox }, { ...example, checks: [] }, delivery)).toEqual({
      status: 'unjudged',
    })
    expect(sandbox.specs).toHaveLength(0)
  })

  it('runs in order once with a shared sandbox and stops at the first nonzero exit', async () => {
    const sandbox = new FakeSandbox((cmd) =>
      cmd.includes('prepare.cjs')
        ? { stdout: '{"ready":true}' }
        : { exitCode: cmd.endsWith('second') ? 127 : 0, stdout: 'passed' },
    )
    const execute = vi.spyOn(sandbox.backend, 'execute')
    const checks = ['first', 'second', 'third'].map((command) => ({ name: command, command }))
    expect(
      await judgeCase({ sandbox, checkMs: 321 }, { ...example, checks }, delivery),
    ).toMatchObject({
      status: 'failed',
      command: 'second',
      exitCode: 127,
    })
    expect(execute.mock.calls.slice(1)).toEqual([
      ['cd /tmp/judge-work && first', { timeoutMs: 321 }],
      ['cd /tmp/judge-work && second', { timeoutMs: 321 }],
    ])
    expect(sandbox.specs).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })

  it('gives timeout precedence even over a zero exit', async () => {
    const sandbox = new FakeSandbox(() => ({ stdout: '{"ready":true}', timedOut: true }))
    vi.spyOn(sandbox.backend, 'execute').mockResolvedValueOnce({
      stdout: '{"ready":true}',
      stderr: '',
      timedOut: false,
      exitCode: 0,
    })
    expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
      status: 'too_slow',
      command: 'npm test',
    })
    expect(sandbox.stopped).toBe(1)
  })

  it('fails closed and stops on preparation errors', async () => {
    const sandbox = new FakeSandbox(() => ({ exitCode: 1 }))
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({ status: 'failed' })
    expect(sandbox.backend.commands).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })
})
