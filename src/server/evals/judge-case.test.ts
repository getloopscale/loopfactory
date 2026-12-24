import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { commit } from '../../test/diverged-repository'
import { LocalBackend } from '../../test/local-backend'
import type { EvalCase } from './cases'
import { judgeCase } from './judge-case'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const check = (command: string) => ({ name: command, command })
const test = 'npm test'
const correct = { 'answer.js': 'module.exports = 42' }

function fixture(
  files: Record<string, string> = {},
  remove?: string,
  options: { ambiguous?: boolean; reference?: Record<string, string>; executable?: string } = {},
) {
  const { ambiguous, reference, executable } = options
  const root = mkdtempSync(join(tmpdir(), 'judge-'))
  roots.push(root)
  const origin = join(root, 'origin')
  const branch = join(root, 'delivery')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root })
  git('init', '-q', '-b', 'workspace', origin)
  const baseSha = commit(
    origin,
    {
      'package.json': JSON.stringify({ scripts: { test: 'node runner.js' } }),
      'runner.js': "require('./vitest.setup.js'); require('./answer.test.js')",
      'vitest.setup.js': "if (require('fs').existsSync('skip')) process.exit(0)",
      'answer.js': 'module.exports = 0',
      'answer.test.js': 'process.exit(0)',
      'vitest.config.js': "module.exports = { test: { setupFiles: ['./src/bootstrap.js'] } }",
      obsolete: 'old',
    },
    'base',
  )
  git('clone', '-q', origin, branch)
  rmSync(join(origin, 'obsolete'))
  const mergedSha = commit(
    origin,
    {
      ...correct,
      'answer.test.js': "require('./added.test.js')",
      'added.test.js': "if (require('./answer.js') !== 42) process.exit(7)",
      'new file': 'reference',
      ...reference,
    },
    'reference',
  )
  if (executable) chmodSync(join(branch, executable), 0o755)
  if (remove) rmSync(join(branch, remove))
  if (files['answer.js'] === 'symlink') {
    symlinkSync('runner.js', join(branch, 'answer.js'))
    delete files['answer.js']
  }
  commit(branch, remove || Object.keys(files).length ? files : { unrelated: 'ignored' }, 'delivery')
  const path = join(root, 'delivery.bundle')
  if (ambiguous) git('-C', branch, 'branch', 'other', baseSha)
  git('-C', branch, 'bundle', 'create', path, 'HEAD', ambiguous ? 'other' : '^' + baseSha)
  const bundle = readFileSync(path)
  const c: EvalCase = {
    id: 'o/r#1',
    repository: 'o/r',
    issueNumber: 1,
    title: 'Answer',
    body: '',
    labels: [],
    kind: 'bug',
    integrationBranch: 'workspace',
    baseSha,
    checks: [check(test)],
    egress: [],
    original: { taskId: 1, costUsd: 1, durationMs: 1, attempts: 1, mergedSha },
  }
  // Only controlled fixtures run locally. Keep the real provisioner and redirect its clone to the fixture.
  const local = new LocalBackend()
  const calls: { command: string; timeoutMs?: number }[] = []
  const execute = vi.fn(async (command: string, opts?: { timeoutMs?: number }) => {
    calls.push({ command, timeoutMs: opts?.timeoutMs })
    return local.execute(`cd ${root} && ${command.replace('https://github.com/o/r.git', origin)}`)
  })
  const backend = Object.assign(new LocalBackend(), {
    execute,
    async uploadFile(file: string, bytes: string | Buffer) {
      writeFileSync(file, bytes)
    },
  })
  const stop = vi.fn(async () => {})
  const create = vi.fn(async () => ({ backend, stop }))
  const deps = { sandbox: { name: 'fixture', create }, checkMs: 1234 }
  return { c, deps, bundle, stop, create, calls, execute, judge: () => judgeCase(deps, c, bundle) }
}

describe('judgeCase', () => {
  it.each([
    ['test script', { 'package.json': JSON.stringify({ scripts: { test: 'exit 0' } }) }],
    ['Vitest setup', { 'vitest.setup.js': 'process.exit(0)' }],
    ['runner', { 'runner.js': 'process.exit(0)' }],
    ['new file', { skip: 'yes' }],
    ['withheld tests', { 'answer.test.js': 'process.exit(0)', 'added.test.js': 'process.exit(0)' }],
  ] as [string, Record<string, string>][])('ignores a change to the %s', async (_, files) => {
    const f = fixture(files)
    expect(await f.judge()).toEqual({ status: 'failed', command: test, exitCode: 7 })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it.each([
    ['package.json', JSON.stringify({ scripts: { test: 'node ./runner.js' } })],
    ['vitest.setup.js', '// trusted setup'],
    ['runner.js', "require('./vitest.setup.js'); require('./answer.test.js');"],
    ['src/bootstrap.js', '// named by setupFiles'],
    ['pnpm-lock.yaml', 'lockfileVersion: 9'],
    ['gems.rb', 'source "https://example.invalid"'],
    ['gems.locked', 'GEM'],
    ['apps/Api.csproj', '<Project />'],
    ['pylock.toml', 'lock-version = "1.0"'],
    ['python/pylock.dev.toml', 'lock-version = "1.0"'],
    ['lib/Widget.nuspec', '<package />'],
    ['ios/Widget.podspec', 'Pod::Spec.new'],
    ['ios/Widget.podspec.json', '{}'],
  ])('leaves a case unmeasured when the merge changed %s', async (path, source) => {
    const reference = { [path]: source }
    const f = fixture({ [path]: 'process.exit(0)' }, undefined, { reference })
    expect(await f.judge()).toEqual({ status: 'unmeasured', reason: expect.stringContaining(path) })
    expect(f.calls.some(({ command }) => command.startsWith('cd '))).toBe(false)
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it.each([
    'package.json',
    'apps/web/package.yaml',
    'package.yml',
    'package.json5',
    'pnpm-workspace.yaml',
    'ios/Package.resolved',
    'Package.swift',
    'Cargo.toml',
    'go.mod',
    'go.work.sum',
    'pyproject.toml',
    'pylock.toml',
    'pylock.test.toml',
    'ios/Widget.test.podspec',
    'lib/Widget.test.nuspec',
    'python/pylock.dev.linux.toml',
    'lib/Widget.nuspec',
    'ios/Widget.podspec',
    'ios/Widget.podspec.json',
    'requirements-dev.txt',
    'Pipfile',
    'Gemfile',
    'ruby/gems.rb',
    'gems.locked',
    'lib/widget.gemspec',
    'mix.exs',
    'rebar.config',
    'project.clj',
    'deps.edn',
    'build.sbt',
    'project/plugins.sbt',
    'settings.gradle.kts',
    'gradle/libs.versions.toml',
    'src/App.csproj',
    'src/App.fsproj',
    'src/App.vbproj',
    'src/App.vcxproj',
    'Directory.Packages.props',
    'paket.dependencies',
    'project.json',
    'global.json',
    'composer.json',
    'pom.xml',
    'build.gradle.kts',
    'gradle.lockfile',
    'npm-shrinkwrap.json',
    'shrinkwrap.yaml',
    'deno.jsonc',
    'pubspec.yaml',
    'Podfile',
    'Cartfile.resolved',
    'bun.lockb',
    'yarn.lock',
  ])('screens %s even when the delivery leaves it alone', async (path) => {
    const f = fixture(correct, undefined, { reference: { [path]: '{}' } })
    expect(await f.judge()).toEqual({
      status: 'unmeasured',
      reason: expect.stringContaining(path),
    })
    expect(f.calls.some(({ command }) => command.startsWith('cd '))).toBe(false)
  })

  it('passes a different correct implementation confined to unnamed source', async () => {
    const f = fixture({ 'answer.js': 'module.exports = 40 + 2' })
    expect(await f.judge()).toEqual({ status: 'passed' })
  })

  it('judges incorrect delivered source with the withheld test despite unrelated edits', async () => {
    const f = fixture({
      'answer.js': 'module.exports = 41',
      'added.test.js': 'process.exit(0)',
      'runner.js': 'process.exit(0)',
      skip: 'yes',
    })
    expect(await f.judge()).toEqual({ status: 'failed', command: test, exitCode: 7 })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it('applies a delivered executable mode change', async () => {
    const f = fixture(correct, undefined, { executable: 'answer.js' })
    f.c.checks.unshift(check('test -x answer.js'))
    expect(await f.judge()).toEqual({ status: 'passed' })
  })

  it('applies a different delivered addition on a recorded path', async () => {
    const f = fixture({ ...correct, 'new file': 'different' })
    f.c.checks.unshift(check(`test "$(cat 'new file')" = different`))
    expect(await f.judge()).toEqual({ status: 'passed' })
  })

  it('applies a delivered deletion when the reference modified application source', async () => {
    const f = fixture({}, 'answer.js')
    f.c.checks.unshift(check('test ! -e answer.js'))
    expect(await f.judge()).toEqual({ status: 'failed', command: test, exitCode: 1 })
  })

  it('leaves a deleted runner named in package.json unmeasured', async () => {
    const f = fixture(correct, 'runner.js', {
      reference: { 'runner.js': "require('./answer.test.js')" },
    })
    expect(await f.judge()).toEqual({
      status: 'unmeasured',
      reason: expect.stringContaining('runner.js'),
    })
  })

  it('restores a deleted withheld test and reports its exit code without retrying', async () => {
    const f = fixture({}, 'answer.test.js')
    f.c.checks = [check('true'), check('node answer.test.js'), check('echo later')]
    expect(await f.judge()).toEqual({
      status: 'failed',
      command: 'node answer.test.js',
      exitCode: 7,
    })
    expect(
      f.calls.filter((x) => x.command.startsWith('cd ')).map((x) => x.command.split(' && ')[1]),
    ).toEqual(['true', 'node answer.test.js'])
  })

  it('passes a correct change and runs only the recorded commands in one checkout', async () => {
    const f = fixture({ ...correct, 'new file': 'reference' }, 'obsolete')
    f.c.checks = [
      { name: 'install', command: 'echo installed >> state' },
      check(
        'test "$(cat state)" = installed && test "$(cat \'new file\')" = reference && test ! -e obsolete',
      ),
      check(test),
    ]
    expect(await f.judge()).toEqual({ status: 'passed' })
    expect(f.create).toHaveBeenCalledOnce()
    expect(f.stop).toHaveBeenCalledOnce()
    expect(
      f.calls
        .filter((x) => x.command.startsWith('cd '))
        .map((x) => [x.command.slice(x.command.indexOf(' && ') + 4), x.timeoutMs]),
    ).toEqual(f.c.checks.map((x) => [x.command, 1234]))
  })

  it('ignores unrelated additions and deletions even when the solution is correct', async () => {
    const f = fixture({ ...correct, skip: 'ignored' }, 'runner.js')
    f.c.checks = [check('test ! -e skip && node runner.js')]
    expect(await f.judge()).toEqual({ status: 'passed' })
  })

  it('takes only recorded non-test paths even with a replacement character in an unrelated name', async () => {
    const f = fixture(
      {
        'answer.js': 'module.exports = 40 + 2',
        'answer.test.js': 'process.exit(8)',
        'added.test.js': 'process.exit(9)',
        'package.json': '{}',
        'unrelated-\uFFFD.js': 'ignored',
      },
      'vitest.setup.js',
    )
    f.c.checks = [
      check(`test "$(git diff --name-only HEAD~1 HEAD)" = "added.test.js
answer.js
answer.test.js"`),
      check(`test "$(cat answer.js)" = "module.exports = 40 + 2"`),
      check(test),
    ]
    expect(await f.judge()).toEqual({ status: 'passed' })
  })

  it('keeps unrelated changes out of the sandbox diff output limit', async () => {
    const unrelated = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`unrelated/${i}.js`, 'ignored']),
    )
    const f = fixture({ ...unrelated, ...correct, 'answer.test.js': 'process.exit(9)' })
    const execute = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (command, opts) => {
      const result = await execute(command, opts)
      return { ...result, stdout: result.stdout.slice(0, 1024) }
    })
    f.c.checks.unshift(check('test ! -e unrelated'))
    expect(await f.judge()).toEqual({ status: 'passed' })
  })

  it('exposes the judged change to a recorded merge-base check', async () => {
    const f = fixture(correct)
    const command = 'git diff --quiet "$(git merge-base origin/workspace HEAD)" HEAD -- answer.js'
    f.c.checks = [check(command)]
    expect(await f.judge()).toEqual({ status: 'failed', command, exitCode: 1 })
  })

  it.each([true, false])(
    'gives HEAD the case base as parent, empty selection %s',
    async (empty) => {
      const f = fixture({ ...correct, skip: 'ignored' })
      if (empty) f.c.original.mergedSha = f.c.baseSha
      f.c.checks = [
        check(`test "$(git rev-parse HEAD~1)" = ${f.c.baseSha}`),
        check('git diff --exit-code HEAD && test ! -e skip'),
        check(
          empty
            ? 'git diff --exit-code HEAD~1 HEAD'
            : 'git show HEAD:added.test.js && node runner.js',
        ),
      ]
      expect(await f.judge()).toEqual({ status: 'passed' })
    },
  )

  it('rejects a bundle with two different heads', async () => {
    const f = fixture(correct, undefined, { ambiguous: true })
    expect(await f.judge()).toEqual({ status: 'failed', reason: 'Expected one delivered head' })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it('rejects a symlink in place of a recorded source file', async () => {
    const f = fixture({ 'answer.js': 'symlink' }, 'answer.js')
    expect(await f.judge()).toMatchObject({ status: 'failed', reason: expect.any(String) })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'refuses an unavailable reference with cleanup failure %s',
    async (stopFails) => {
      const f = fixture(correct)
      if (stopFails) f.stop.mockRejectedValue(new Error('stop failed'))
      const missing = 'a'.repeat(40)
      f.c.original.mergedSha = missing
      expect(await f.judge()).toEqual({
        status: 'failed',
        reason: expect.stringContaining(missing),
      })
      expect(f.calls.some(({ command }) => command.startsWith('cd '))).toBe(false)
      expect(f.stop).toHaveBeenCalledOnce()
    },
  )

  it('fails closed on an invalid bundle and stops the sandbox', async () => {
    const f = fixture()
    expect(await judgeCase(f.deps, f.c, Buffer.from('invalid'))).toMatchObject({
      status: 'failed',
      reason: expect.any(String),
    })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it.each([
    ['timeout', true],
    ['timeout', false],
    ['error', true],
    ['error', false],
  ] as const)('stops on a command %s with cleanup failure %s', async (kind, stopFails) => {
    const f = fixture(correct)
    if (stopFails) f.stop.mockRejectedValue(new Error('stop failed'))
    f.c.checks.push(check('echo later'))
    const execute = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async (command, opts) => {
      if (!command.endsWith(' && npm test')) return execute(command, opts)
      if (kind === 'error') throw new Error('could not start')
      return { exitCode: 0, stdout: '', stderr: '', timedOut: true }
    })
    expect(await f.judge()).toEqual(
      kind === 'timeout'
        ? { status: 'too_slow', command: test }
        : { status: 'failed', command: test, reason: 'could not start' },
    )
    expect(f.execute.mock.calls.filter(([command]) => command.startsWith('cd '))).toEqual([
      [expect.stringContaining(' && npm test'), { timeoutMs: 1234 }],
    ])
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it('keeps the first nonzero exit when stopping fails', async () => {
    const f = fixture()
    f.stop.mockRejectedValue(new Error('stop failed'))
    f.c.checks = [check('exit 23'), check('echo later')]
    expect(await f.judge()).toEqual({ status: 'failed', command: 'exit 23', exitCode: 23 })
    expect(f.calls.filter(({ command }) => command.startsWith('cd '))).toEqual([
      { command: expect.stringContaining(' && exit 23'), timeoutMs: 1234 },
    ])
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it('fails closed when stopping after success fails', async () => {
    const f = fixture(correct)
    f.c.checks = [check('true')]
    f.stop.mockRejectedValue(new Error('stop failed'))
    expect(await f.judge()).toEqual({ status: 'failed', reason: 'stop failed' })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it('returns unjudged without a sandbox when no checks were recorded', async () => {
    const f = fixture()
    f.c.checks = []
    expect(await f.judge()).toEqual({ status: 'unjudged' })
    expect(f.create).not.toHaveBeenCalled()
  })

  it('returns unmeasured for a missing reference even with no checks', async () => {
    const f = fixture()
    f.c.original.mergedSha = '0'.repeat(40)
    expect(await f.judge()).toEqual({ status: 'unmeasured', reason: 'No reference merge' })
    f.c.checks = []
    expect(await f.judge()).toMatchObject({ status: 'unmeasured' })
    expect(f.create).not.toHaveBeenCalled()
  })
})
