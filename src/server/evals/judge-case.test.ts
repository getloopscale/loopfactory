import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { LocalSandbox } from 'loopzero-agents/sandbox'
import { divergedRepository, commit } from '../../test/diverged-repository'
import { expect, it, vi } from 'vitest'
import { FakeSandbox } from '../factory/fake-sandbox'
import type { EvalCase } from './cases'
import { judgeCase } from './judge-case'

const c = (JSON.parse(readFileSync('evals/cases.json', 'utf8')) as EvalCase[]).find(
  (x) => x.quick && x.issueNumber === 63,
)!
const delivery = {
  bundle: Buffer.from('branch'),
  transcript: Buffer.from(
    JSON.stringify([
      { role: 'planner', summary: 'plan' },
      { role: 'builder', summary: 'done' },
      { role: 'reviewer', summary: 'approve' },
    ]),
  ),
}
it.each([0, 1, 124])(
  'judges withheld tests by exit %i regardless of the candidate approval',
  async (exitCode) => {
    const provider = new FakeSandbox((cmd) => {
      if (cmd.includes('--diff-filter=AM')) return { stdout: 'test/original.test.js\0' }
      if (cmd.includes('&& npm test')) return { exitCode }
    })
    const env = {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    }
    const result = await judgeCase(env, c, delivery)
    expect(result.passed).toBe(exitCode === 0)
    expect(result.cause).toBe(exitCode === 124 ? 'environment' : undefined)
    if (exitCode === 124) expect(result.reason).toContain('too_slow')
    expect(provider.backend.files.get('/tmp/withheld')).toBe('test/original.test.js\0')
    const commands = provider.backend.commands.join('\n')
    expect(commands).toContain('checkout -q --detach ' + c.baseSha)
    expect(commands).toContain('merge-base --is-ancestor ' + c.baseSha + ' FETCH_HEAD')
    expect(commands).toContain('restore --worktree --source=' + c.original.mergedSha)
    expect(provider.backend.binary.get('/tmp/delivered.bundle')).toEqual(delivery.bundle)
    expect(provider.ran.at(-1)?.egress).not.toContainEqual(env.github)
    expect(provider.stopped).toBe(1)
    const second = await judgeCase(env, c, delivery)
    expect(second).toEqual(result)
    expect(provider.specs).toHaveLength(2)
    expect(provider.specs[0].owner).toMatchObject({ owner: 'eval', caseId: c.id })
    expect(provider.specs[1].owner).not.toEqual(provider.specs[0].owner)
    expect(provider.stopped).toBe(2)
  },
)

it('does not count an absent reference merge or an empty test delta', async () => {
  const provider = new FakeSandbox()
  const env = {
    provider,
    github: { domain: 'github.com' },
    agents: [],
    signal: new AbortController().signal,
  }
  expect(await judgeCase(env, { ...c, checks: [], integrationChecks: [] }, delivery)).toMatchObject(
    {
      passed: false,
      cause: 'environment',
      reachedVerdict: false,
    },
  )
  for (const mergedSha of ['0'.repeat(40), c.original.mergedSha]) {
    expect(
      await judgeCase(env, { ...c, original: { ...c.original, mergedSha } }, delivery),
    ).toMatchObject({ passed: false, cause: 'environment' })
  }
  expect(provider.stopped).toBe(1)
})

// Real git transport and test execution in disposable fixture directories. Only
// the provider's network and filesystem roots are substituted here.
it.each([
  [41, false],
  [42, false],
  [41, true],
  [42, true],
  ['timeout', false],
] as const)(
  'overwrites a candidate’s passing test before checking answer %s (setup rewrites test: %s)',
  async (answer, rewrite) => {
    const source = divergedRepository({
      behind: false,
      branch: {
        'value.cjs':
          answer === 'timeout'
            ? 'setTimeout(() => {}, 1000); module.exports=42'
            : 'module.exports=' + answer,
        'check.test.cjs': 'process.exit(0)',
      },
    })
    const root = mkdtempSync(join(tmpdir(), 'judge-'))
    try {
      const { baseSha } = source
      const bundle = join(root, 'branch.bundle')
      execFileSync('git', ['-C', source.dir, 'bundle', 'create', bundle, 'HEAD', '^' + baseSha])
      const original = commit(
        source.dir,
        {
          'value.cjs': 'module.exports=42',
          'check.test.cjs': "if (require('./value.cjs') !== 42) throw Error('wrong answer')",
        },
        'reference tests',
      )
      const map = (s: string) =>
        s
          .replaceAll('/tmp/', root + '/')
          .replaceAll('https://github.com/' + c.repository + '.git', source.dir)
      class FixtureSandbox extends LocalSandbox {
        override execute(cmd: string, options?: Parameters<LocalSandbox['execute']>[1]) {
          return super.execute(map(cmd), options)
        }
        override uploadFile(path: string, data: string | Buffer) {
          return super.uploadFile(map(path), data)
        }
      }
      const backend = new FixtureSandbox({ workDir: root })
      const provider = {
        name: 'fixture',
        create: async () => ({ backend, updateEgress: async () => {}, stop: async () => {} }),
      }
      const result = await judgeCase(
        {
          provider,
          github: { domain: 'github.com' },
          agents: [],
          signal: new AbortController().signal,
        },
        {
          ...c,
          baseSha,
          checks: [
            ...(rewrite
              ? [{ name: 'prepare', command: "printf 'process.exit(0)' > check.test.cjs" }]
              : []),
            { name: 'test', command: 'node check.test.cjs' },
          ],
          original: { ...c.original, mergedSha: original },
        },
        { ...delivery, bundle: readFileSync(bundle) },
        false,
        answer === 'timeout' ? 100 : undefined,
      )
      if (answer === 'timeout') {
        expect(result).toMatchObject({
          passed: false,
          reachedVerdict: false,
          cause: 'environment',
          reason: expect.stringContaining('too_slow: test'),
        })
        return
      }
      expect(result.passed).toBe(answer === 42)
      expect(result.cause).toBeUndefined()
    } finally {
      rmSync(source.dir, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it('reports trial checks without credit when there is no historical merge', async () => {
  const provider = new FakeSandbox()
  const result = await judgeCase(
    {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    },
    { ...c, original: { ...c.original, mergedSha: '0'.repeat(40) } },
    delivery,
    true,
  )
  expect(provider.backend.commands.at(-1)).toContain('npm test')
  expect(result).toMatchObject({
    passed: false,
    cause: 'environment',
    reason: expect.stringContaining('Trial checks passed'),
  })
})

it('keeps failed trial checks without a reference out of the comparison', async () => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes('&& npm test')) return { exitCode: 1 }
  })
  const result = await judgeCase(
    {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    },
    { ...c, original: { ...c.original, mergedSha: '0'.repeat(40) } },
    delivery,
    true,
  )
  expect(result).toMatchObject({
    passed: false,
    cause: 'environment',
    reachedVerdict: false,
    reason: expect.stringContaining('Trial check failed'),
  })
})

it('requires every recorded check including integration checks to finish within its limit', async () => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes('--diff-filter=AM')) return { stdout: 'tests/held.test.ts\0' }
  })
  const execute = provider.backend.execute.bind(provider.backend)
  vi.spyOn(provider.backend, 'execute').mockImplementation(async (cmd) => {
    const result = await execute(cmd)
    return cmd.includes('&& verify-integration') ? { ...result, timedOut: true } : result
  })
  const result = await judgeCase(
    {
      provider,
      github: { domain: 'github.com' },
      agents: [],
      signal: new AbortController().signal,
    },
    { ...c, integrationChecks: [{ name: 'integration', command: 'verify-integration' }] },
    delivery,
  )
  expect(provider.backend.commands.filter((cmd) => cmd.startsWith('(cd /tmp/judge &&'))).toEqual([
    expect.stringContaining('npm test'),
    expect.stringContaining('verify-integration'),
  ])
  expect(result).toMatchObject({
    passed: false,
    cause: 'environment',
    reason: expect.stringContaining('too_slow'),
  })
})

it('observes installation alone only in trial, even with withheld tests', async () => {
  const provider = new FakeSandbox((cmd) => {
    if (cmd.includes('--diff-filter=AM')) return { stdout: 'test/original.test.js\0' }
  })
  const env = {
    provider,
    github: { domain: 'github.com' },
    agents: [],
    signal: new AbortController().signal,
  }
  const install = { ...c, checks: [{ name: 'install', command: 'npm ci' }] }
  expect(await judgeCase(env, install, delivery)).toMatchObject({
    trialOnly: true,
    passed: false,
    reachedVerdict: false,
  })
  expect(provider.specs).toHaveLength(0)
  expect(await judgeCase(env, install, delivery, true)).toMatchObject({
    trialOnly: true,
    passed: false,
    reachedVerdict: false,
    reason: expect.stringContaining('Trial checks passed'),
  })
  expect(provider.backend.commands.at(-1)).toContain('npm ci')
  expect(await judgeCase(env, { ...install, integrationChecks: c.checks }, delivery)).toMatchObject(
    {
      passed: true,
      reachedVerdict: true,
    },
  )
  expect(provider.backend.commands.at(-1)).toContain('npm test')
})
