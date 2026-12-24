import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

function fixture(files: Record<string, string> = {}, remove?: string, ambiguous = false) {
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
    },
    'reference',
  )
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
    const f = fixture({ ...correct, 'new file': 'candidate' }, 'obsolete')
    f.c.checks = [
      { name: 'install', command: 'echo installed >> state' },
      check(
        'test "$(cat state)" = installed && test "$(cat \'new file\')" = candidate && test ! -e obsolete',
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

  it('rejects a bundle with two different heads', async () => {
    const f = fixture(correct, undefined, true)
    expect(await f.judge()).toEqual({ status: 'failed', reason: 'Expected one delivered head' })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it('rejects a symlink in place of a recorded source file', async () => {
    const f = fixture({ 'answer.js': 'symlink' }, 'answer.js')
    expect(await f.judge()).toMatchObject({ status: 'failed', reason: expect.any(String) })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it('fails closed on an invalid bundle and stops the sandbox', async () => {
    const f = fixture()
    expect(await judgeCase(f.deps, f.c, Buffer.from('invalid'))).toMatchObject({
      status: 'failed',
      reason: expect.any(String),
    })
    expect(f.stop).toHaveBeenCalledOnce()
  })

  it.each(['timeout', 'error'])('stops on a command %s', async (kind) => {
    const f = fixture(correct)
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
