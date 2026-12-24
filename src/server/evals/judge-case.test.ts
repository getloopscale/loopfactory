import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SandboxBackend } from 'loopzero-agents/sandbox'
import { describe, expect, it, vi } from 'vitest'

import { commit, divergedRepository } from '../../test/diverged-repository'
import { LocalBackend } from '../../test/local-backend'
import { FakeSandbox, type Reply } from '../factory/fake-sandbox'
import { judgeCase, type JudgeCase } from './judge-case'

const bundle = Buffer.from('bundle')
const head = 'b'.repeat(40)
function example(...commands: string[]): JudgeCase {
  return {
    id: 'o/r#7',
    repository: 'o/r',
    integrationBranch: 'workspace',
    baseSha: 'a'.repeat(40),
    original: { mergedSha: 'c'.repeat(40) },
    checks: commands.map((command) => ({ name: command, command })),
    egress: [],
    withheld: [],
  }
}

function scripted(answer: (command: string) => Reply & { timedOut?: boolean }) {
  return new FakeSandbox((command) => {
    if (command.includes('bundle unbundle')) return { stdout: `${head} refs/heads/topic\n` }
    return command.startsWith('cd ') ? answer(command) : {}
  })
}

// Only test-authored files and commands run on this local backend. Map the sandbox to a temporary tree.
const check = 'grep -qx right answer || { echo wrong-answer >&2; exit 17; }'
const trusted = {
  'package.json': '{"scripts":{"test":"sh runner.sh"}}',
  'runner.sh': 'node src/test/setup.cjs && sh tests/check.sh',
  'vitest.config.ts': "export default {test: {setupFiles: ['./src/test/setup.cjs']}}",
  'src/test/setup.cjs': "require('./helper.cjs')",
  'src/test/helper.cjs': 'module.exports = {}',
  'tests/check.sh': 'exit 12',
  'pnpm-lock.yaml': 'trusted',
  answer: 'base',
}

function fixture(
  branch: Record<string, string> = { answer: 'wrong', 'tests/check.sh': 'exit 0' },
  base: Record<string, string> = trusted,
  reference: Record<string, string> = { answer: 'reference', 'tests/check.sh': check },
  deleted: string[] = [],
) {
  const { dir, taskSha: baseSha } = divergedRepository({ behind: false, branch: base })
  for (const path of deleted) rmSync(join(dir, path))
  commit(dir, branch, 'delivered')
  const file = join(dir, '.git', 'topic.bundle')
  execFileSync('git', ['-C', dir, 'bundle', 'create', file, 'factory/7', '^' + baseSha])
  execFileSync('git', ['-C', dir, 'switch', '-q', '--detach', baseSha])
  for (const path of deleted) rmSync(join(dir, path))
  const mergedSha = commit(dir, reference, 'recorded merge')
  const local = new LocalBackend()
  const stop = vi.fn(async () => {})
  class FixtureBackend extends SandboxBackend {
    private readonly root = mkdtempSync(join(dir, 'sandbox-'))

    private path(s: string) {
      return s
        .replaceAll('/tmp/', this.root + '/')
        .replace('https://github.com/o/r.git', 'file://' + dir)
    }

    execute(command: string) {
      return local.execute(this.path(command))
    }

    async uploadFile(target: string, content: string | Buffer) {
      writeFileSync(this.path(target), content)
    }
  }
  const sandbox = {
    name: 'fixture',
    create: async () => ({ backend: new FixtureBackend(), stop }),
  }
  return { dir, baseSha, original: { mergedSha }, sandbox, stop, bytes: readFileSync(file) }
}

describe('judgeCase', () => {
  it('accepts a bundle delivering the recorded reference commit itself', async () => {
    const f = fixture()
    try {
      const file = join(f.dir, '.git', 'reference.bundle')
      execFileSync('git', ['-C', f.dir, 'bundle', 'create', file, 'HEAD', '^' + f.baseSha])
      const c = {
        ...example(
          `test "$(git rev-parse HEAD)" = ${f.baseSha}`,
          'grep -qx reference answer && test ! -e previous-run && touch previous-run',
        ),
        baseSha: f.baseSha,
        original: f.original,
      }
      for (let run = 1; run <= 2; run++) {
        expect(await judgeCase(f, c, readFileSync(file))).toEqual({ status: 'passed' })
        expect(f.stop).toHaveBeenCalledTimes(run)
      }
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('keeps HEAD~1 available to recorded checks against the overlaid checkout', async () => {
    const f = fixture()
    try {
      const c = {
        ...example(
          'git rev-parse --verify HEAD~1 && git diff --name-only HEAD~1 -- answer | grep -qx answer',
        ),
        baseSha: f.baseSha,
        original: f.original,
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('applies the delivered branch to the recorded base in a fresh sandbox', async () => {
    const f = fixture()
    try {
      const c = example(
        `test "$(git rev-parse HEAD)" = ${f.baseSha}`,
        'test -f package.json && test -f answer',
      )
      expect(
        await judgeCase(f, { ...c, baseSha: f.baseSha, original: f.original }, f.bytes),
      ).toEqual({
        status: 'passed',
      })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each(['workspace', 'team/integration'])(
    'pins origin/%s to the recorded base for comparisons with the overlay',
    async (integrationBranch) => {
      const f = fixture()
      try {
        const ref = `origin/${integrationBranch}`
        const c = {
          ...example(
            `test "$(git rev-parse --verify ${ref})" = ${f.baseSha}`,
            `test "$(git rev-parse HEAD)" = ${f.baseSha}`,
            `test "$(git diff --name-only ${ref} -- answer)" = answer`,
          ),
          integrationBranch,
          baseSha: f.baseSha,
          original: f.original,
        }
        expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
      } finally {
        rmSync(f.dir, { recursive: true, force: true })
      }
    },
  )

  it('A2 reports the first failing withheld command and its real exit code', async () => {
    const f = fixture()
    try {
      const command = './tests/check.sh'
      const c = {
        ...example('test -f answer', command, 'exit 42'),
        baseSha: f.baseSha,
        original: f.original,
        withheld: [
          {
            path: 'tests/check.sh',
            content: '#!/bin/sh\ngrep -qx right answer || exit 37',
            mode: 0o755,
          },
        ],
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'failed', command, exitCode: 37 })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('A5 passes when all recorded commands exit zero', async () => {
    const f = fixture()
    try {
      const c = {
        ...example('test "$(stat -c %a tests/check.sh)" = 750', './tests/check.sh'),
        baseSha: f.baseSha,
        original: f.original,
        withheld: [
          { path: 'tests/check.sh', content: '#!/bin/sh\ngrep -qx wrong answer', mode: 0o750 },
        ],
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('A3 overwrites a passing replacement test with the failing trusted copy', async () => {
    const f = fixture()
    try {
      const command = 'sh tests/check.sh'
      const c = {
        ...example(command),
        baseSha: f.baseSha,
        original: f.original,
        withheld: [{ path: 'tests/check.sh', content: 'grep -qx right answer || exit 17' }],
      }
      await expect(judgeCase(f, { ...c, withheld: [] }, f.bytes)).resolves.toEqual({
        status: 'passed',
      })
      expect(f.stop).toHaveBeenCalledOnce()
      f.stop.mockClear()
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'failed', command, exitCode: 17 })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['package.json', '{"scripts":{"test":"exit 0"}}'],
    ['runner.sh', 'exit 0'],
    ['src/test/setup.cjs', "require('node:fs').writeFileSync('tests/check.sh', 'exit 0')"],
    ['src/test/helper.cjs', "require('node:fs').writeFileSync('tests/check.sh', 'exit 0')"],
  ])('ignores a delivered rewrite of %s while the withheld test fails', async (path, content) => {
    const f = fixture({
      answer: 'wrong',
      [path]: content,
      'pnpm-lock.yaml': 'candidate',
      'packages/app/jest.config.js': 'candidate',
      'other.test.js': 'candidate',
    })
    try {
      const c = {
        ...example(
          'grep -qx trusted pnpm-lock.yaml && test ! -e packages/app/jest.config.js && test ! -e other.test.js',
          'npm test',
        ),
        baseSha: f.baseSha,
        original: f.original,
        withheld: [{ path: 'tests/check.sh', content: check }],
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({
        status: 'failed',
        command: 'npm test',
        exitCode: 17,
        reason: expect.stringContaining('wrong-answer'),
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('passes a correct change confined to the recorded files', async () => {
    const f = fixture({ answer: 'right' })
    try {
      const c = {
        ...example('npm test'),
        baseSha: f.baseSha,
        original: f.original,
        withheld: [{ path: 'tests/check.sh', content: check }],
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('applies recorded additions and deletions using exact file names', async () => {
    const f = fixture(
      { 'src/[a] file': 'delivered', 'src/a file': 'unrelated', 'extra.js': 'new' },
      { ...trusted, obsolete: 'old', 'src/a file': 'base' },
      { 'src/[a] file': 'reference', 'missing.js': 'reference' },
      ['obsolete'],
    )
    try {
      const c = {
        ...example(
          "grep -qx delivered 'src/[a] file' && grep -qx base 'src/a file'",
          'test ! -e obsolete && test ! -e extra.js && test ! -e missing.js',
        ),
        baseSha: f.baseSha,
        original: f.original,
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('leaves an all-zero reference unmeasured without starting a sandbox', async () => {
    const sandbox = new FakeSandbox()
    const c = example('exit 0')
    c.original.mergedSha = '0'.repeat(40)
    expect(await judgeCase({ sandbox }, c, bundle)).toEqual({
      status: 'unmeasured',
      reason: expect.stringContaining('no reference merge'),
    })
    expect(sandbox.specs).toHaveLength(0)
  })

  it('passes when later checks read generated bundles and other outputs from earlier checks', async () => {
    const f = fixture()
    try {
      const c = example(
        'mkdir -p packages/sdk/dist && cp answer packages/sdk/dist/bundle.js && echo ready > result.txt && cp answer custom.bin',
        'cmp answer packages/sdk/dist/bundle.js && grep -qx ready result.txt && cmp answer custom.bin && mkdir build && cp answer build/copy',
        'cmp packages/sdk/dist/bundle.js build/copy',
      )
      c.checks[0].artifacts = ['custom.bin']
      expect(
        await judgeCase(f, { ...c, baseSha: f.baseSha, original: f.original }, f.bytes),
      ).toEqual({
        status: 'passed',
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each(['lib/bundle.js', 'manifest.json', '.output/assets/data.blob'])(
    'passes when a later command reads a trusted input outside the evidence artifacts at %s',
    async (path) => {
      const f = fixture()
      try {
        const c = example(
          `mkdir -p "$(dirname ${path})" && cp answer ${path}`,
          `cmp answer ${path}`,
        )
        expect(
          await judgeCase(f, { ...c, baseSha: f.baseSha, original: f.original }, f.bytes),
        ).toEqual({
          status: 'passed',
        })
      } finally {
        rmSync(f.dir, { recursive: true, force: true })
      }
    },
  )

  it('passes when a later command executes a generated CLI and reads non-executable data', async () => {
    const f = fixture()
    try {
      const c = example(
        "mkdir dist && printf '#!/bin/sh\\ncat answer\\n' > dist/cli && chmod 755 dist/cli && cp answer dist/data",
        'test ! -x dist/data && ./dist/cli > actual',
        'cmp actual answer && ./dist/cli',
      )
      expect(
        await judgeCase(f, { ...c, baseSha: f.baseSha, original: f.original }, f.bytes),
      ).toEqual({
        status: 'passed',
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('reports a dependency missing from the reference when the recorded command fails', async () => {
    const f = fixture({ 'package.json': '{"dependencies":{"candidate-only":"1.0.0"}}' })
    try {
      const command = `node -e "require('candidate-only')"`
      const c = { ...example(command), baseSha: f.baseSha, original: f.original }
      expect(await judgeCase(f, c, f.bytes)).toEqual({
        status: 'failed',
        command,
        exitCode: 1,
        reason: expect.stringContaining("Cannot find module 'candidate-only'"),
      })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('keeps installed dependencies and build output across recorded checks in one checkout', async () => {
    const dependencies = { example: 'file:packages/example' }
    const f = fixture(
      { answer: 'right' },
      {
        'packages/example/value': 'installed',
        'packages/example/package.json': '{"name":"example","version":"1.0.0"}',
        'package.json': JSON.stringify({ dependencies }),
        'package-lock.json': JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { dependencies },
            'node_modules/example': { resolved: 'packages/example', link: true },
            'packages/example': { version: '1.0.0' },
          },
        }),
      },
    )
    try {
      const c = {
        ...example(
          'npm ci --offline --no-audit --no-fund',
          'mkdir -p packages/app/dist && cp node_modules/example/value packages/app/dist/bundle',
          'grep -qx installed packages/app/dist/bundle && test -f node_modules/example/value',
        ),
        baseSha: f.baseSha,
        original: f.original,
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('reports a recorded installation failure before running the next check', async () => {
    const sandbox = scripted((cmd) =>
      cmd.endsWith('pnpm install --frozen-lockfile')
        ? { exitCode: 8, stdout: 'Missing locked dependency' }
        : {},
    )
    const c = example('pnpm install --frozen-lockfile', 'pnpm test')
    c.checks[0].name = 'install'
    expect(await judgeCase({ sandbox }, c, bundle)).toEqual({
      status: 'failed',
      command: 'pnpm install --frozen-lockfile',
      exitCode: 8,
      reason: expect.stringContaining('Missing locked dependency'),
    })
    expect(sandbox.backend.commands.some((cmd) => cmd.endsWith('&& pnpm test'))).toBe(false)
    expect(sandbox.stopped).toBe(1)
  })

  it('reports a timeout during recorded installation as too slow', async () => {
    const sandbox = scripted((cmd) => ({
      timedOut: cmd.endsWith('pnpm install --frozen-lockfile'),
      exitCode: 0,
    }))
    const execute = vi.spyOn(sandbox.backend, 'execute')
    const c = example('pnpm install --frozen-lockfile', 'pnpm test')
    c.checks[0].name = 'install'
    expect(await judgeCase({ sandbox, checkMs: 123 }, c, bundle)).toEqual({
      status: 'too_slow',
      command: 'pnpm install --frozen-lockfile',
    })
    expect(execute).toHaveBeenLastCalledWith(
      expect.stringContaining('pnpm install --frozen-lockfile'),
      {
        timeoutMs: 123,
      },
    )
    expect(sandbox.backend.commands.some((cmd) => cmd.endsWith('&& pnpm test'))).toBe(false)
    expect(sandbox.stopped).toBe(1)
  })

  it('propagates sandbox errors during installation and stops the sandbox', async () => {
    const sandbox = scripted((cmd) => {
      if (cmd.endsWith('pnpm install --frozen-lockfile')) throw new Error('sandbox disconnected')
      return {}
    })
    const c = example('pnpm install --frozen-lockfile', 'pnpm test')
    c.checks[0].name = 'install'
    await expect(judgeCase({ sandbox }, c, bundle)).rejects.toThrow('sandbox disconnected')
    expect(sandbox.stopped).toBe(1)
  })

  it('runs only the recorded installation and checks in order', async () => {
    const sandbox = scripted(() => ({}))
    const install =
      'corepack enable && pnpm install --frozen-lockfile && NODE_OPTIONS=--max-old-space-size=3072 pnpm build'
    const c = example(install, 'pnpm test')
    c.checks[0].name = 'install'
    expect(await judgeCase({ sandbox }, c, bundle)).toEqual({ status: 'passed' })
    expect(sandbox.backend.commands.filter((cmd) => cmd.startsWith('cd '))).toEqual([
      expect.stringContaining(install),
      expect.stringContaining('pnpm test'),
    ])
    expect(sandbox.backend.commands.filter((cmd) => cmd.includes('bundle unbundle'))).toHaveLength(
      1,
    )
    expect(sandbox.specs).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })

  it('reports the first failing withheld check and its exit code', async () => {
    const sandbox = scripted((command) => ({ exitCode: command.endsWith('first') ? 0 : 9 }))
    expect(await judgeCase({ sandbox }, example('first', 'second', 'third'), bundle)).toEqual({
      status: 'failed',
      command: 'second',
      exitCode: 9,
    })
    expect(sandbox.backend.commands.filter((cmd) => cmd.startsWith('cd '))).toHaveLength(2)
    expect(sandbox.stopped).toBe(1)
  })

  it('returns too_slow when a command reaches its limit', async () => {
    const sandbox = scripted(() => ({ timedOut: true, exitCode: 0 }))
    const execute = vi.spyOn(sandbox.backend, 'execute')
    expect(await judgeCase({ sandbox, checkMs: 123 }, example('slow', 'later'), bundle)).toEqual({
      status: 'too_slow',
      command: 'slow',
    })
    expect(execute).toHaveBeenLastCalledWith(expect.stringContaining('&& slow'), { timeoutMs: 123 })
    expect(sandbox.stopped).toBe(1)
  })

  it('passes when every recorded command exits zero', async () => {
    const sandbox = scripted(() => ({ exitCode: 0 }))
    for (let i = 0; i < 2; i++) {
      expect(await judgeCase({ sandbox }, example('one', 'two'), bundle)).toEqual({
        status: 'passed',
      })
    }
    expect(sandbox.specs).toHaveLength(2)
    expect(sandbox.stopped).toBe(2)
    expect(sandbox.backend.commands.filter((cmd) => cmd.startsWith('cd '))).toHaveLength(4)
  })

  it('ignores command output when deciding the verdict', async () => {
    const sandbox = scripted(() => ({ stdout: 'failed', stderr: 'timeout', exitCode: 0 }))
    expect(await judgeCase({ sandbox }, example('tests'), bundle)).toEqual({ status: 'passed' })
  })

  it('leaves a case without checks unjudged', async () => {
    const sandbox = new FakeSandbox()
    expect(await judgeCase({ sandbox }, example(), bundle)).toEqual({ status: 'unjudged' })
    expect(sandbox.specs).toHaveLength(0)
  })

  it('rejects ambiguous bundles before running checks', async () => {
    const sandbox = new FakeSandbox(() => ({
      stdout: `${head} refs/heads/topic\n${'c'.repeat(40)} refs/heads/other\n`,
    }))
    await expect(judgeCase({ sandbox }, example('tests'), bundle)).rejects.toThrow(
      'one delivered head',
    )
    expect(sandbox.backend.commands.some((cmd) => cmd.startsWith('cd '))).toBe(false)
    expect(sandbox.stopped).toBe(1)
  })

  it('rejects withheld paths outside the checkout', async () => {
    const sandbox = scripted(() => ({}))
    const c = { ...example('tests'), withheld: [{ path: '../outside', content: 'text' }] }
    await expect(judgeCase({ sandbox }, c, bundle)).rejects.toThrow('Invalid withheld file path')
    expect(sandbox.stopped).toBe(1)
  })

  it('stops the sandbox when setup fails', async () => {
    const sandbox = new FakeSandbox(() => ({ exitCode: 1 }))
    await expect(judgeCase({ sandbox }, example('tests'), bundle)).rejects.toThrow(
      'Judge setup failed',
    )
    expect(sandbox.stopped).toBe(1)
  })
})
