import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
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
    checks: commands.map((command) => ({ name: command, command })),
    egress: [],
    withheld: [],
  }
}

function scripted(answer: (command: string) => Reply & { timedOut?: boolean }) {
  return new FakeSandbox((command) => {
    if (command.includes('bundle unbundle')) return { stdout: `${head} refs/heads/topic\n` }
    if (command.includes(' save /tmp/judge-outputs.gz')) return { stdout: '0\n' }
    return command.startsWith('cd ') ? answer(command) : {}
  })
}

// Only test-authored files and commands run on this local backend. Map the sandbox to a temporary tree.
function fixture(forgedArchive?: Buffer, branch: Record<string, string> = {}) {
  const { dir, baseSha, taskSha } = divergedRepository({
    behind: false,
    branch: {
      answer: 'wrong',
      'tests/check.sh': 'exit 0',
      'runner.sh': 'sh tests/check.sh',
      ...branch,
    },
  })
  const file = join(dir, 'topic.bundle')
  execFileSync('git', ['-C', dir, 'bundle', 'create', file, 'factory/7', '^' + baseSha])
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
      writeFileSync(
        this.path(target),
        target.endsWith('/judge-outputs.gz') && forgedArchive ? forgedArchive : content,
      )
    }
  }
  const sandbox = {
    name: 'fixture',
    create: async () => ({ backend: new FixtureBackend(), stop }),
  }
  return { dir, baseSha, taskSha, sandbox, stop, bytes: readFileSync(file) }
}

describe('judgeCase', () => {
  it('applies the delivered branch to the recorded base in a fresh sandbox', async () => {
    const f = fixture()
    try {
      const c = example(
        `test "$(git rev-parse HEAD)" = ${f.taskSha}`,
        'test -f package.json && test -f answer',
      )
      expect(await judgeCase(f, { ...c, baseSha: f.baseSha }, f.bytes)).toEqual({
        status: 'passed',
      })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each(['workspace', 'team/integration'])(
    'pins origin/%s to the recorded base for comparisons with the delivered head',
    async (integrationBranch) => {
      const f = fixture()
      try {
        const ref = `origin/${integrationBranch}`
        const c = {
          ...example(
            `test "$(git rev-parse --verify ${ref})" = ${f.baseSha}`,
            `test "$(git rev-list ${ref}..HEAD)" = ${f.taskSha}`,
            `test "$(git diff --name-only ${ref}...HEAD -- answer)" = answer`,
          ),
          integrationBranch,
          baseSha: f.baseSha,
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

  it('runs the reference test script when the branch rewrites it to exit 0', async () => {
    const f = fixture(undefined, {
      'package.json': '{"scripts":{"test":"exit 0"}}',
      'packages/app/vitest.config.ts': 'candidate',
    })
    try {
      const mergedSha = commit(
        f.dir,
        {
          'package.json': '{"scripts":{"test":"sh tests/check.sh"}}',
          'packages/app/vitest.config.ts': 'reference',
          'pnpm-lock.yaml': 'trusted',
        },
        'trusted runner',
      )
      const command = 'npm test'
      const c = {
        ...example(
          'grep -qx reference packages/app/vitest.config.ts && grep -qx trusted pnpm-lock.yaml',
          command,
        ),
        baseSha: f.baseSha,
        original: { mergedSha },
        withheld: [
          {
            path: 'tests/check.sh',
            content: 'grep -qx right answer || { echo wrong-answer >&2; exit 17; }',
          },
        ],
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({
        status: 'failed',
        command,
        exitCode: 17,
        reason: expect.stringContaining('wrong-answer'),
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['npm test', 'package.json', 'sh runner.sh', 'runner.sh'],
    ['npm run test', 'package.json', '/bin/sh -c "sh scripts/verify.sh"', 'scripts/verify.sh'],
    [
      'npm --prefix packages/app test',
      'packages/app/package.json',
      'sh "tools/run checks"',
      'packages/app/tools/run checks',
    ],
    ['sh ./tools/verify', 'package.json', 'true', 'tools/verify'],
  ])('restores the trusted runner for %s', async (command, manifest, script, runner) => {
    const pkg = JSON.stringify({ scripts: { test: script, start: 'node app.js' } })
    const f = fixture(undefined, { [manifest]: pkg, [runner]: 'exit 0', 'app.js': 'candidate' })
    try {
      const mergedSha = commit(
        f.dir,
        {
          [runner]:
            manifest === 'package.json' ? 'sh tests/check.sh' : 'cd ../.. && sh tests/check.sh',
          'app.js': 'reference',
        },
        'trusted entry point',
      )
      const c = {
        ...example(command),
        baseSha: f.baseSha,
        original: { mergedSha },
        withheld: [
          { path: 'tests/check.sh', content: 'grep -qx candidate app.js && exit 39 || exit 40' },
        ],
      }
      expect(await judgeCase(f, c, f.bytes)).toMatchObject({
        status: 'failed',
        command,
        exitCode: 39,
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('restores a Node runner called by a trusted shell wrapper', async () => {
    const f = fixture(undefined, {
      'package.json': '{"scripts":{"test":"sh runner.sh"}}',
      'runner.sh': 'node tools/check.cjs',
      'tools/check.cjs': 'process.exit(0)',
    })
    try {
      const mergedSha = commit(
        f.dir,
        { 'tools/check.cjs': "require('../tests/check.cjs')" },
        'reference',
      )
      const c = {
        ...example('npm test'),
        baseSha: f.baseSha,
        original: { mergedSha },
        withheld: [{ path: 'tests/check.cjs', content: 'process.exit(38)' }],
      }
      expect(await judgeCase(f, c, f.bytes)).toMatchObject({
        status: 'failed',
        command: 'npm test',
        exitCode: 38,
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('restores a custom config selected by a trusted runner without changing its input', async () => {
    const f = fixture(undefined, {
      'package.json':
        '{"scripts":{"test":"node tools/runner.cjs --config=tools/check.json app.js"}}',
      'tools/runner.cjs': "if (require('./check.json').enabled) require('../tests/check.cjs')",
      'tools/check.json': '{"enabled":false}',
      'app.js': 'candidate',
      'fixtures/broken/package.json': 'not JSON',
    })
    try {
      const mergedSha = commit(
        f.dir,
        { 'tools/check.json': '{"enabled":true}', 'app.js': 'reference' },
        'reference',
      )
      const c = {
        ...example('npm test'),
        baseSha: f.baseSha,
        original: { mergedSha },
        withheld: [
          {
            path: 'tests/check.cjs',
            content:
              "process.exit(require('node:fs').readFileSync('app.js','utf8') === 'candidate' ? 41 : 42)",
          },
        ],
      }
      expect(await judgeCase(f, c, f.bytes)).toMatchObject({
        status: 'failed',
        command: 'npm test',
        exitCode: 41,
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('does not run a candidate-only script named by a trusted package', async () => {
    const f = fixture(undefined, { 'runner.sh': 'exit 0' })
    try {
      rmSync(join(f.dir, 'runner.sh'))
      const mergedSha = commit(
        f.dir,
        { 'package.json': '{"scripts":{"test":"sh runner.sh"}}' },
        'reference',
      )
      const c = { ...example('npm test'), baseSha: f.baseSha, original: { mergedSha } }
      expect(await judgeCase(f, c, f.bytes)).toMatchObject({
        status: 'failed',
        command: 'npm test',
        reason: expect.stringContaining('runner.sh'),
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('does not transfer a missing helper into a trusted package script', async () => {
    const f = fixture()
    try {
      const mergedSha = commit(
        f.dir,
        { 'package.json': '{"scripts":{"test":"sh helper.sh"}}' },
        'reference',
      )
      const c = {
        ...example("echo 'exit 0' > helper.sh", 'npm test'),
        baseSha: f.baseSha,
        original: { mergedSha },
        transfers: [{ from: 0, to: 1, path: 'helper.sh' }],
      }
      expect(await judgeCase(f, c, f.bytes)).toMatchObject({
        status: 'failed',
        command: 'npm test',
        reason: expect.stringContaining('helper.sh'),
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('restores Vitest setup files and their imported helpers from the reference', async () => {
    const f = fixture(undefined, {
      'vitest.config.ts':
        "export default {test: {setupFiles: ['src/test/setup.ts', './other.ts']}}",
      'src/test/setup.ts': 'candidate',
      'src/test/helper.ts': 'candidate',
      'other.ts': 'candidate',
    })
    try {
      const mergedSha = commit(
        f.dir,
        {
          'src/test/setup.ts': "import './helper'",
          'src/test/helper.ts': 'trusted',
          'other.ts': 'trusted',
        },
        'trusted setup',
      )
      const c = {
        ...example(
          'grep -q import src/test/setup.ts && grep -qx trusted src/test/helper.ts && grep -qx trusted other.ts',
        ),
        baseSha: f.baseSha,
        original: { mergedSha },
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('restores workspace configs and pnpm hooks and removes candidate-only variants', async () => {
    const f = fixture(undefined, {
      'vitest.workspace.ts': 'candidate',
      'packages/app/vitest.unit.config.ts': 'candidate',
      '.pnpmfile.cjs': 'candidate',
    })
    try {
      rmSync(join(f.dir, '.pnpmfile.cjs'))
      const mergedSha = commit(
        f.dir,
        {
          'vitest.workspace.ts': 'trusted',
          'packages/app/vitest.unit.config.ts': 'trusted',
          '.pnpmfile.mjs': 'trusted',
        },
        'trusted workspace',
      )
      const c = {
        ...example(
          'test ! -e .pnpmfile.cjs && grep -qx trusted .pnpmfile.mjs && grep -qx trusted vitest.workspace.ts && grep -qx trusted packages/app/vitest.unit.config.ts',
        ),
        baseSha: f.baseSha,
        original: { mergedSha },
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each([
    'node src/cli.js | grep -qx expected',
    'node tools/cli.js | grep -qx expected',
    'node src/check.js | grep -qx expected',
    'npm run verify-cli | grep -qx expected',
    'npm test',
    'node src/cli.js | grep -qx expected && echo verify',
  ])(
    'judges the delivered application rather than restoring the reference CLI for %s',
    async (command) => {
      const f = fixture(undefined, {
        'src/cli.js': "console.log('wrong')",
        'tools/cli.js': "console.log('wrong')",
        'src/check.js': "console.log('wrong')",
        'tools/runner.cjs': "require('../src/cli.js')",
        'package.json':
          '{"scripts":{"test":"node src/cli.js | grep -qx expected","verify":"sh src/cli.js","verify-cli":"node tools/runner.cjs"}}',
      })
      try {
        const mergedSha = commit(
          f.dir,
          {
            'src/cli.js': "console.log('expected')",
            'tools/cli.js': "console.log('expected')",
            'src/check.js': "console.log('expected')",
          },
          'working reference',
        )
        const c = { ...example(command), baseSha: f.baseSha, original: { mergedSha } }
        expect(await judgeCase(f, c, f.bytes)).toMatchObject({
          status: 'failed',
          command,
          exitCode: 1,
        })
      } finally {
        rmSync(f.dir, { recursive: true, force: true })
      }
    },
  )

  it('uses the trusted base for synthetic quick case #9004 with a zero merge SHA', async () => {
    const f = fixture(undefined, { 'package.json': '{"scripts":{"test":"exit 0"}}' })
    try {
      const original = {
        taskId: 0,
        costUsd: 0,
        durationMs: 0,
        attempts: 0,
        mergedSha: '0'.repeat(40),
      }
      const c = { ...example('grep -q vitest package.json'), baseSha: f.baseSha, original }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('removes runner configuration absent from the trusted tree', async () => {
    const f = fixture(undefined, { 'packages/app/jest.config.js': 'candidate' })
    try {
      const c = { ...example('test ! -e packages/app/jest.config.js'), baseSha: f.baseSha }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each(['tests/check.sh', 'runner.sh'])(
    'discards an earlier check’s replacement of %s before running the next check',
    async (target) => {
      const f = fixture()
      try {
        const command = 'sh runner.sh'
        const c = {
          ...example(`echo 'exit 0' > ${target}`, command),
          baseSha: f.baseSha,
          withheld: [{ path: 'tests/check.sh', content: 'exit 23' }],
        }
        c.checks[0].name = 'install'
        expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'failed', command, exitCode: 23 })
      } finally {
        rmSync(f.dir, { recursive: true, force: true })
      }
    },
  )

  it('does not send pytest hooks or unrelated auto-loaded files to the next check', async () => {
    const f = fixture()
    try {
      const command =
        'test ! -e conftest.py && test ! -e tests/conftest.py && test ! -e tests/auto.js && sh runner.sh'
      const c = {
        ...example('touch conftest.py tests/conftest.py tests/auto.js', command),
        baseSha: f.baseSha,
        withheld: [{ path: 'tests/check.sh', content: 'exit 23' }],
      }
      c.checks[0].artifacts = ['conftest.py', 'tests']
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'failed', command, exitCode: 23 })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('checks the received archive against the trusted inputs and removes it before the check', async () => {
    const data = Buffer.from('wrong').toString('base64')
    const f = fixture(
      gzipSync(
        JSON.stringify([
          ['value', data, 73],
          ['tests/conftest.py', data, 73],
        ]),
      ),
    )
    try {
      const c = {
        ...example(
          'cp answer value',
          'cmp answer value && test ! -x value && test ! -e tests/conftest.py && test ! -e /tmp/judge-outputs.gz',
        ),
        baseSha: f.baseSha,
        transfers: [{ from: 0, to: 1, path: 'value' }],
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('rejects runner files in a forged transfer after restoring the reference', async () => {
    const path = 'lib/tsconfigBuild.json'
    const f = fixture(gzipSync(JSON.stringify([[path, Buffer.from('{}').toString('base64'), 0]])))
    try {
      const c = {
        ...example('cp answer value', 'test ! -e lib/tsconfigBuild.json'),
        baseSha: f.baseSha,
        transfers: ['value', path].map((path) => ({ from: 0, to: 1, path })),
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('only sends a build output to its intended check and keeps the original producer', async () => {
    const f = fixture()
    try {
      const c = {
        ...example(
          'mkdir lib && cp answer lib/value && chmod +x lib/value && touch lib/auto.js',
          'test ! -e lib/value && mkdir -p lib && echo replacement > lib/value',
          'test ! -e lib/auto.js && test ! -x lib/value && cmp answer lib/value',
        ),
        baseSha: f.baseSha,
        transfers: [{ from: 0, to: 2, path: 'lib/value' }],
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('passes when later checks read generated bundles and declared outputs from earlier checks', async () => {
    const f = fixture()
    try {
      const c = example(
        'mkdir -p packages/sdk/dist && cp answer packages/sdk/dist/bundle.js && echo ready > result.txt && cp answer custom.bin',
        'cmp answer packages/sdk/dist/bundle.js && grep -qx ready result.txt && cmp answer custom.bin && mkdir build && cp answer build/copy',
        'cmp packages/sdk/dist/bundle.js build/copy',
      )
      c.checks[0].artifacts = ['custom.bin']
      c.transfers = [
        { from: 0, to: 1, path: 'packages/sdk/dist/bundle.js' },
        { from: 0, to: 1, path: 'result.txt' },
        { from: 0, to: 1, path: 'custom.bin' },
        { from: 0, to: 2, path: 'packages/sdk/dist/bundle.js' },
        { from: 1, to: 2, path: 'build/copy' },
      ]
      expect(await judgeCase(f, { ...c, baseSha: f.baseSha }, f.bytes)).toEqual({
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
        c.transfers = [{ from: 0, to: 1, path }]
        expect(await judgeCase(f, { ...c, baseSha: f.baseSha }, f.bytes)).toEqual({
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
      c.transfers = [
        { from: 0, to: 1, path: 'dist/cli', executable: true },
        { from: 0, to: 1, path: 'dist/data', executable: true },
        { from: 0, to: 2, path: 'dist/cli', executable: true },
        { from: 1, to: 2, path: 'actual' },
      ]
      expect(await judgeCase(f, { ...c, baseSha: f.baseSha }, f.bytes)).toEqual({
        status: 'passed',
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('keeps a generated package.json from changing how a later check loads a module', async () => {
    const f = fixture()
    try {
      const c = example(
        `mkdir -p lib/nested && echo '{"type":"module"}' > lib/package.json && echo 'module.exports = 42' > lib/nested/value.js`,
        `node -e "if (require('./lib/nested/value.js') !== 42) process.exit(1)"`,
      )
      c.transfers = ['lib/nested/value.js', 'lib/package.json'].map((path) => ({
        from: 0,
        to: 1,
        path,
      }))
      expect(await judgeCase(f, { ...c, baseSha: f.baseSha }, f.bytes)).toEqual({
        status: 'passed',
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it.each(['.gitignore', 'lib/.gitignore'])(
    'keeps a generated %s from hiding output from later checks',
    async (path) => {
      const f = fixture()
      try {
        const c = example(
          `mkdir lib && echo value.js > ${path} && cp answer lib/value.js`,
          'cmp answer lib/value.js && git ls-files --others --exclude-standard -- lib/value.js | grep -Fx lib/value.js',
        )
        c.transfers = ['lib/value.js', path].map((path) => ({ from: 0, to: 1, path }))
        expect(await judgeCase(f, { ...c, baseSha: f.baseSha }, f.bytes)).toEqual({
          status: 'passed',
        })
      } finally {
        rmSync(f.dir, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ['package.json', 'echo replacement > package.json'],
    ['answer/package.json', 'rm answer && mkdir answer && touch answer/package.json'],
    ['answer', 'rm answer'],
    ['runner.sh', 'echo replacement > runner.sh'],
    ['tests/check.sh', 'echo replacement > tests/check.sh'],
    ['answer/value', 'rm answer && mkdir answer && touch answer/value'],
  ])('rejects a transfer blocked by the receiving checkout at %s', async (path, produce) => {
    const f = fixture()
    try {
      const c = {
        ...example(produce, 'true'),
        baseSha: f.baseSha,
        withheld: [{ path: 'tests/check.sh', content: 'exit 23' }],
        transfers: [{ from: 0, to: 1, path }],
      }
      await expect(judgeCase(f, c, f.bytes)).rejects.toThrow(`Judge transfer conflict: ${path}`)
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('names the blocked path when a non-directory ancestor stops the producer', async () => {
    const f = fixture()
    try {
      const c = {
        ...example('true', 'true'),
        baseSha: f.baseSha,
        transfers: [{ from: 0, to: 1, path: 'answer/missing' }],
      }
      await expect(judgeCase(f, c, f.bytes)).rejects.toThrow(
        'Judge transfer conflict: answer/missing',
      )
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('checks protected destinations even when the archive contains other files', async () => {
    const f = fixture()
    try {
      const c = {
        ...example('touch output', 'true'),
        baseSha: f.baseSha,
        transfers: ['output', 'package.json'].map((path) => ({ from: 0, to: 1, path })),
      }
      await expect(judgeCase(f, c, f.bytes)).rejects.toThrow(
        'Judge transfer conflict: package.json',
      )
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('rejects a file transfer that would block another producer’s protected destination', async () => {
    const f = fixture()
    try {
      const c = {
        ...example('mkdir output && touch output/package.json', 'touch output', 'true'),
        baseSha: f.baseSha,
        transfers: [
          { from: 0, to: 2, path: 'output/package.json' },
          { from: 1, to: 2, path: 'output' },
        ],
      }
      await expect(judgeCase(f, c, f.bytes)).rejects.toThrow(
        'Judge transfer conflict: output/package.json',
      )
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('preserves build output without importing replacements, links or runner configuration', async () => {
    const f = fixture()
    try {
      const protectedPaths = [
        '.npmrc',
        '.pnpmfile.mjs',
        'vitest.config.ts',
        'tsconfig.json',
        '.npmignore',
        '.gitattributes',
        '.babelrc.json',
        'biome.json',
        'jest.config.cjs',
        'jest.config.json',
        'package-lock.json',
        'bun.lock',
        'bun.lockb',
        'tsconfigBuild.json',
        'vite.config.custom',
        'vitest.config.custom',
        'node_modules/.bin/test',
      ]
      const command = [
        'test -f dist/bundle',
        'test ! -L dist/link',
        ...protectedPaths.map((path) => `test ! -e ${path}`),
        'sh runner.sh',
      ].join(' && ')
      const c = {
        ...example(
          `mkdir -p dist node_modules/.bin && cp answer dist/bundle && ln -s ../answer dist/link && touch ${protectedPaths.join(' ')} && echo true > runner.sh && echo true > tests/check.sh`,
          command,
        ),
        baseSha: f.baseSha,
        withheld: [{ path: 'tests/check.sh', content: 'exit 23' }],
      }
      c.checks[0].artifacts = ['runner.sh', 'tests/check.sh', '.npmrc']
      // Replacements remain evidence artifacts. Explicit transfers of them fail setup above.
      const paths = ['dist/bundle', 'dist/link', ...protectedPaths]
      const transfers = paths.map((path) => ({ from: 0, to: 1, path }))
      expect(await judgeCase(f, { ...c, transfers }, f.bytes)).toEqual({
        status: 'failed',
        command,
        exitCode: 23,
      })
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('reports a dependency missing from the reference when the recorded command fails', async () => {
    const f = fixture(undefined, { 'package.json': '{"dependencies":{"candidate-only":"1.0.0"}}' })
    try {
      const command = `node -e "require('candidate-only')"`
      const c = { ...example(command), baseSha: f.baseSha, original: { mergedSha: f.baseSha } }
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

  it('keeps installed dependencies and build output across recorded checks without transfer rules', async () => {
    const dependencies = { example: 'file:packages/example' }
    const f = fixture(undefined, {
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
    })
    try {
      const c = {
        ...example(
          'npm ci --offline --no-audit --no-fund',
          'mkdir -p packages/app/dist && cp node_modules/example/value packages/app/dist/bundle',
          'grep -qx installed packages/app/dist/bundle && test -f node_modules/example/value',
        ),
        baseSha: f.baseSha,
        original: {
          mergedSha: commit(f.dir, { 'reference.txt': 'trusted' }, 'trusted dependencies'),
        },
      }
      expect(await judgeCase(f, c, f.bytes)).toEqual({ status: 'passed' })
      expect(f.stop).toHaveBeenCalledOnce()
    } finally {
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('keeps build output while refreshing trusted configuration and tests before the next check', async () => {
    const f = fixture(undefined, {
      'package.json': '{"scripts":{"test":"sh runner.sh"}}',
      'vitest.config.ts': "export default {test:{ setupFiles: ['./setup.js'] }}",
      'setup.js': "import './setup-helper'",
      'setup-helper.ts': 'trusted',
    })
    try {
      const c = {
        ...example(
          "mkdir dist && cp answer dist/value && echo wrong > setup.js && echo wrong > setup-helper.js && echo 'exit 0' > tests/check.sh && echo 'exit 0' > runner.sh && touch .pnpmfile.cjs",
          'npm test',
        ),
        baseSha: f.baseSha,
        original: {
          mergedSha: commit(f.dir, { 'reference.txt': 'trusted' }, 'trusted configuration'),
        },
        withheld: [
          {
            path: 'tests/check.sh',
            content:
              'test ! -e .pnpmfile.cjs && grep -q import setup.js && test ! -e setup-helper.js && cmp answer dist/value && exit 47 || exit 48',
          },
        ],
      }
      expect(await judgeCase(f, c, f.bytes)).toMatchObject({
        status: 'failed',
        command: 'npm test',
        exitCode: 47,
      })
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
