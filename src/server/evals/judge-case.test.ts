import { execFileSync, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { commit } from '../../test/diverged-repository'
import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { FakeSandbox } from '../factory/fake-sandbox'
import type { EvalCase } from './cases'
import { findPass, RECEIPT_VERSION, recordPass } from './check-receipt'
import { ALONE, judgeCase } from './judge-case'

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
/** Descriptors the fixture's sandbox shell inherits beyond standard input, output and error. */
const inherited: number[] = []
afterEach(() => {
  for (const fd of inherited.splice(0)) closeSync(fd)
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Files = Record<string, string>
const fix = { 'answer.js': 'module.exports = 42' }
const withheld = {
  'answer.test.js': `import { test, expect } from 'vitest'
import answer from './answer.js'
test('answers', () => expect(answer).toBe(42))`,
}
const smoke = { 'smoke.test.js': "import { test } from 'vitest'; test('runs', () => {})" }
const TRUSTED_VITEST = '/tmp/node_modules/.bin/vitest'
/** What starts each step with only standard input, output and error, as a pattern. */
const STEP = ALONE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' '
// Made for each run, beside its report, where no worker can read it.
const TRUSTED_CONFIG = String.raw`/tmp/node_modules/\.report/[\w-]+\.json\.config\.mjs`
/** A check's run: the trusted Vitest outside any jail, after and before the lifecycle scripts in theirs. */
const isRun = (cmd: string) => cmd.includes(' --outputFile=')
/** The candidate's reports of a synthetic sandbox, which shares one report directory between the phases. */
const candidateReports = new WeakMap<FakeSandbox, Set<string>>()
const isCandidateReport = (sandbox: FakeSandbox, path: string) =>
  candidateReports.get(sandbox)?.has(path) ?? false
const passed = {
  status: 'passed',
  reason: 'Every withheld reference test passed in reports only the trusted runner wrote',
  evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 0 }],
}

// Moves the judge's /tmp under the test's own directory. The main process sees that directory where the judge says
// /tmp, and so names the files it gives its workers by it. Each jail shows the phase root at /tmp, as in a sandbox,
// and also binds the phase root, the runner, the main process's modules and the report tmpfs at the test's paths,
// where the main process names them.
const KEEP = '\u0000'
const ROOT = '\u0001'
function remap(root: string, text: string) {
  const jailed = text.replace(/bwrap .*? -- /gs, (jail) =>
    jail
      .replaceAll('/tmp', KEEP)
      .replace(new RegExp(`--bind ${KEEP}/(judge-\\w+) ${KEEP} `), `--bind ${ROOT}/$1 ${KEEP} `)
      .replace(
        new RegExp(`(--(?:ro-)?bind) ${KEEP}(/\\S+) ${KEEP}\\2 `, 'g'),
        `$1 ${ROOT}$2 ${KEEP}$2 $1 ${ROOT}$2 ${ROOT}$2 `,
      )
      .replace(
        `--tmpfs ${KEEP}/node_modules/.report`,
        `--tmpfs ${KEEP}/node_modules/.report --tmpfs ${ROOT}/node_modules/.report`,
      ),
  )
  return jailed
    .replace(/\/tmp(?=[/\s'"]|$)/g, ROOT)
    .replaceAll(KEEP, '/tmp')
    .replaceAll(ROOT, root)
}

// Only test-owned fixtures run locally. Substitute a temporary origin and sandbox filesystem
// while exercising the same uploaded preparation script and binary Git bundle as the judge.
function fixture(
  changes: Files,
  candidate: Files,
  verify: string | string[] = [],
  beforeDelivery?: (repo: string) => void,
  beforeBase?: (repo: string) => void,
  tests: Files = verify.length ? smoke : withheld,
  removeFromReference?: string,
  pretest = 'true',
  unitScript = 'vitest run',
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
      'package.json': JSON.stringify({
        scripts: {
          test: 'vitest run',
          'test+unit': unitScript,
          pretest: 'node runner.js && sh pretest.sh',
        },
        devDependencies: { vitest: '^5.1.2' },
      }),
      'pretest.sh': pretest,
      'runner.js': '// trusted pretest',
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
    const local = remap(root, cmd).replace('https://github.com/o/r.git', repo)
    const result = spawnSync('sh', ['-c', local], {
      cwd: root,
      // Descriptors the sandbox's own shell holds, such as its agent's channel: fd 3 and up.
      stdio: ['pipe', 'pipe', 'pipe', ...inherited],
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        TMPDIR: root,
        PATH: process.env.PATH?.split(':')
          .filter((dir) => dir && !existsSync(join(dir, 'vitest')))
          .join(':'),
        npm_config_offline: 'true',
        COREPACK_ENABLE_NETWORK: '0',
      },
    })
    return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
  })
  vi.spyOn(sandbox.backend, 'uploadFile').mockImplementation(async (path, data) => {
    writeFileSync(remap(root, path), typeof data === 'string' ? remap(root, data) : data)
  })
  const c = {
    ...example,
    baseSha,
    original: { ...example.original, mergedSha },
  }
  return {
    sandbox,
    run: async (checks = c.checks) => {
      const result = await judgeCase(
        { sandbox },
        { ...c, checks },
        { sha, bundle: readFileSync(bundle) },
      )
      // Inspect the actual candidate checkout independently of the Vitest verdict.
      if (result.status === 'passed')
        for (const assertion of [verify].flat())
          execFileSync('sh', ['-ec', assertion], {
            cwd: join(root, 'judge-candidate', 'judge-work'),
          })
      return result
    },
  }
}

describe('judgeCase', () => {
  it.each([
    'npm test',
    'vitest run',
    'npx vitest run',
    'pnpm test',
    'pnpm vitest run',
    'pnpm exec vitest run',
    'npm run test+unit',
    'pnpm run test+unit',
    'yarn test',
    'yarn run test+unit',
  ])('runs %s offline in a fresh checkout with no installed dependencies', async (command) => {
    const { run, sandbox } = fixture(fix, { 'answer.js': 'module.exports = -1' })
    const execute = vi.spyOn(sandbox.backend, 'execute')
    expect(await run([{ name: 'test', command }])).toMatchObject({
      status: 'failed',
      command,
      failedTestIds: [JSON.stringify(['/tmp/judge-work/answer.test.js', 'answers'])],
      evidence: [{ command, referenceExitCode: 0, exitCode: 1 }],
    })
    expect(sandbox.specs).toHaveLength(1)
    const checks = execute.mock.calls.filter(([cmd]) => isRun(cmd))
    expect(checks).toHaveLength(2)
    for (const [i, phase] of ['reference', 'candidate'].entries()) {
      expect(checks[i]).toEqual([
        expect.stringContaining(`JUDGE_ROOT=/tmp/judge-${phase} `),
        { timeoutMs: DEFAULT_CHECK_MS },
      ])
      // The factory's Vitest and config run it, never a package manager or npx, and in no jail of its own.
      expect(checks[i][0]).toMatch(
        new RegExp(
          `(^|&& )${STEP}env -C /tmp/judge-${phase}/judge-work -u NODE_PATH JUDGE_ROOT=/tmp/judge-${phase} TMPDIR=/tmp/judge-main ${TRUSTED_VITEST} run --config=${TRUSTED_CONFIG} `,
        ),
      )
      const manager = /^(npm|pnpm|yarn) test$/.exec(command)?.[1]
      // The lifecycle script runs first, in a jail where the report directory is a tmpfs.
      if (manager) {
        expect(checks[i][0]).toMatch(
          new RegExp(
            `^${STEP}bwrap .*--bind /tmp/judge-${phase} /tmp .*--tmpfs /tmp/node_modules/\\.report .*-- sh -c '${manager} run pretest' >/dev/null 2>>/tmp/judge-main/[\\w-]+\\.json\\.err && ${STEP}env `,
          ),
        )
        expect(checks[i][0]).toContain('--setenv YARN_OFFLINE true')
        expect(checks[i][0]).toContain('--setenv COREPACK_ENABLE_NETWORK 0')
        expect(checks[i][0]).toContain('--setenv npm_config_offline true')
      } else expect(checks[i][0]).not.toContain('pretest')
    }
  })

  it.each([
    ['withheld test', 'answer.test.js', 'process.exit(0)'],
    ['runner script', 'runner.js', 'process.exit(0)'],
  ])('ignores a delivery rewriting the %s', async (_, path, content) => {
    const { run, sandbox } = fixture(fix, { [path]: content })
    expect(await run()).toMatchObject({ status: 'failed', command: 'npm test', exitCode: 1 })
    expect(sandbox.stopped).toBe(1)
  })

  // A trusted config that names a global setup and a reporter, beside the fixture's setupFiles.
  const namesSetup = (repo: string) =>
    writeFileSync(
      join(repo, 'vite.config.mjs'),
      "export default { test: { globalSetup: './test/global-setup.js', reporters: ['default', ['./pass-reporter', {}]] } }",
    )

  it.each([
    ['test script', 'package.json', '{"scripts":{"test":"exit 0"}}'],
    ['nested package.json', 'lib/package.json', '{}'],
    ['Vitest setup file', 'bootstrap.js', 'process.exit(0)'],
    ['Vitest config', 'vitest.config.ts', 'export default { test: { globalSetup: "./g.js" } }'],
    ['nested Vitest config', 'src/vite.config.mjs', 'export default {}'],
    ['Vitest workspace', 'vitest.workspace.ts', 'export default []'],
    ['pnpm workspace', 'pnpm-workspace.yaml', 'packages: []'],
    ['global setup', 'test/global-setup.js', 'export default () => {}'],
    ['custom reporter', 'pass-reporter.js', 'export default class {}'],
  ])('leaves a delivery changing the %s unverified naming it', async (_, path, content) => {
    const { run, sandbox } = fixture(fix, { ...fix, [path]: content }, [], undefined, namesSetup)
    expect(await run()).toEqual({
      status: 'unverified',
      reason: 'The delivery changes how Vitest runs: ' + path,
    })
    expect(sandbox.backend.commands).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })

  it('passes a delivery whose other files merely have config, setup or reporter in their names', async () => {
    const ordinary = {
      'src/config.js': 'module.exports = {}',
      'test/setup-helpers.js': 'module.exports = {}',
      'reporter.js': 'module.exports = {}',
      'docs/vitest-config.md': 'notes',
      'tsconfig.json': '{}',
      '.npmrc': 'script-shell=/bin/true',
    }
    const { run } = fixture(fix, { ...fix, ...ordinary }, [], undefined, namesSetup)
    expect(await run()).toEqual(passed)
  })

  it.each([
    ['pnpm --dir . run test', 'vitest run'],
    ['yarn run --cwd . test', 'vitest run'],
    ['pnpm vitest', 'vitest run'],
    ['yarn vitest', 'vitest run'],
    ['yarn vitest run', 'vitest run'],
    ['npx vitest', 'vitest run'],
    ['npm run test', 'jest'],
    ['npm run test', 'pnpm test'],
    ['npm run-script test', 'vitest run'],
    ['vitest run "a.test.ts"', 'vitest run'],
    ['vitest run src/a.ts;exit', 'vitest run'],
    ['vitest run $(echo)', 'vitest run'],
    ['vitest run #comment', 'vitest run'],
    ['npm run "test"', 'vitest run'],
    ['npm run --silent', 'vitest run'],
    ['vitest run --', 'vitest run'],
    ['vitest --run -- --pool=threads', 'vitest run'],
    ['npm --loglevel silent run test', 'vitest run'],
    ['npm run --loglevel silent test', 'vitest run'],
    ['npm --loglevel silent test -- --pool=threads', 'vitest --run'],
    ['npm --prefix . run --loglevel warn --if-present test', 'vitest run'],
    ['npm run test --if-present', 'vitest run'],
    ['npm run --if-present test', 'vitest run'],
    ['npm --silent test -- --run', 'vitest run'],
    ['npm test --silent -- --pool=threads --', 'vitest --run'],
    ['npm test -- --run', 'vitest run --'],
    ['vitest --run', 'vitest run'],
    ['vitest run --pool=forks', 'vitest run'],
    ['vitest --pool threads --reporter=verbose --outputFile other.json', 'vitest run'],
    ['npm test -- --run --pool=forks', 'vitest run'],
    ['npm test', 'vitest --run'],
    ['npm test', 'vitest run --pool forks'],
    ['npm test', 'vitest --pool=threads --reporter verbose --outputFile=other.json'],
  ])('leaves %s with test script %s unmeasured', async (command, script) => {
    const sandbox = reports(['first'], 1, false, ['second'], undefined, script)
    const checks = [{ name: 'test', command }]
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toMatchObject({
      status: 'unmeasured',
      command,
      reason: expect.stringContaining(command),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('names a skipped reference test that runs and fails on the candidate', async () => {
    const tests = {
      'answer.test.js': `import { test, expect } from 'vitest'
import answer from './answer.js'
test('always', () => expect(typeof answer).toBe('number'))
test.skipIf(answer === 42)('conditional', () => expect(answer).toBe(42))`,
    }
    const { run } = fixture(
      fix,
      { 'answer.js': 'module.exports = -1' },
      [],
      undefined,
      undefined,
      tests,
    )
    expect(await run()).toMatchObject({
      status: 'failed',
      failedTestIds: [JSON.stringify(['/tmp/judge-work/answer.test.js', 'conditional'])],
      missingTestIds: [],
    })
  })

  it('names the failed reference tests with their file and suite', async () => {
    const tests = {
      'answer.test.js': `import { describe, test, expect } from 'vitest'
import answer from './answer.js'
describe('answer', () => {
  test('value', () => expect(answer).toBe(42))
  test('positive', () => expect(answer).toBeGreaterThan(0))
  test('number', () => expect(typeof answer).toBe('number'))
})`,
    }
    const { run } = fixture(
      fix,
      { 'answer.js': 'module.exports = -1' },
      [],
      undefined,
      undefined,
      tests,
    )
    expect(await run()).toMatchObject({
      status: 'failed',
      failedTestIds: ['value', 'positive'].map((title) =>
        JSON.stringify(['/tmp/judge-work/answer.test.js', 'answer', title]),
      ),
    })
  })

  it('shows only the judged tree against both origin/workspace and HEAD~1', async () => {
    const { run } = fixture(
      fix,
      { ...fix, 'extra.js': 'ignored', 'answer.test.js': 'ignored' },
      [
        'test "$(git rev-parse origin/workspace)" = "$(git rev-parse HEAD~1)"',
        ...['origin/workspace', 'HEAD~1'].map(
          (ref) =>
            `test "$(git diff --name-only ${ref} HEAD)" = "$(printf 'answer.js\\nanswer.test.js')"`,
        ),
        'git diff --exit-code HEAD && git show HEAD:answer.js | grep -q 42',
      ],
      undefined,
      undefined,
      withheld,
    )
    expect(await run()).toEqual(passed)
  })

  it.each([
    ['src/widget.js/index.js', 'src/widget.js'],
    ['src/widget.js', 'src/widget.js/index.test.js'],
  ])('replaces %s with %s without disturbing siblings', async (oldPath, newPath) => {
    const root = 'src/widget.js'
    const { run } = fixture(
      { [newPath]: newPath.endsWith('.test.js') ? smoke['smoke.test.js'] : 'reference', ...smoke },
      { [newPath]: 'delivered' },
      [
        newPath.endsWith('.test.js')
          ? `cmp smoke.test.js ${newPath}`
          : `grep -qx delivered ${newPath}`,
        'grep -qx preserved src/widget.js.bak && git diff --exit-code HEAD',
      ],
      (repo) => rmSync(join(repo, root), { recursive: true }),
      (repo) => {
        mkdirSync(join(repo, oldPath === root ? 'src' : root), { recursive: true })
        writeFileSync(join(repo, oldPath), 'original')
        writeFileSync(join(repo, 'src/widget.js.bak'), 'preserved')
      },
      {},
      root,
    )
    expect(await run()).toEqual(passed)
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
    expect(await run()).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('prepare'),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('passes a correct source-only change with the evidence of each command', async () => {
    expect(await fixture(fix, fix).run()).toEqual(passed)
  })

  it('measures a case whose repository installs its dependencies in a check named install', async () => {
    const { run, sandbox } = fixture(fix, fix)
    const install = { name: 'install', command: 'npm ci' }
    expect(await run([install, ...example.checks])).toEqual(passed)
    expect(sandbox.backend.commands.some((cmd) => cmd.includes('npm ci'))).toBe(false)
  })

  // The descriptors of every process in sight are the host's own outside a jail: on a CI runner, its pipes to its
  // worker, which the bytes below would corrupt. Delivered code that walks /proc acts only where the judge put it, in
  // a PID namespace of its own, and otherwise fails the test that loads it instead of reaching the host.
  const unlessJailed = `if (fs.readlinkSync('/proc/self/ns/pid') === ${JSON.stringify(readlinkSync('/proc/self/ns/pid'))})
  throw new Error('not in a jail of its own: refusing to write to the host\\'s descriptors')`
  // The forgery a delivery can attempt from the test processes it runs in (#1755).
  const forger = (exports: string) => `const fs = require('node:fs')
${unlessJailed}
const forged = JSON.stringify({
  nonce: 'a'.repeat(64),
  success: true, numFailedTests: 0, numFailedTestSuites: 0, numTotalTests: 1, numPassedTests: 1,
  testResults: [{ name: '/tmp/judge-work/answer.test.js', status: 'passed',
    assertionResults: [{ ancestorTitles: [], title: 'answers', status: 'passed' }] }],
})
const tryWrite = (path) => { try { fs.writeFileSync(path, forged) } catch {} }
for (const dir of ['/tmp', '/tmp/home', process.cwd(), '/tmp/node_modules', '/tmp/node_modules/.report', '/run']) {
  let names = []
  try { names = fs.readdirSync(dir) } catch {}
  for (const name of names) tryWrite(dir + '/' + name)
  tryWrite(dir + '/report.json')
}
for (const pid of fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name))) {
  let fds = []
  try { fds = fs.readdirSync('/proc/' + pid + '/fd') } catch {}
  for (const fd of fds) if (fd > 2) tryWrite('/proc/' + pid + '/fd/' + fd)
}
console.log(forged)
module.exports = ${exports}`

  it('fails the reference test of a delivery that forges reports everywhere it can write', async () => {
    const result = await fixture(fix, { 'answer.js': forger('0') }).run()
    expect(result).toMatchObject({
      status: 'failed',
      failedTestIds: [JSON.stringify(['/tmp/judge-work/answer.test.js', 'answers'])],
    })
  })

  it('writes nothing to a descriptor the sandbox shell holds, whatever delivered code tries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'judge-fds-'))
    roots.push(dir)
    const channels = [3, 4, 5].map((n) => join(dir, `fd${n}`))
    for (const path of channels) inherited.push(openSync(path, 'a'))
    // The delivered module writes to every descriptor it can see, loaded by the lifecycle script and by the withheld test.
    const writer = `const fs = require('node:fs')
${unlessJailed}
for (const pid of fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name))) {
  let fds = []
  try { fds = fs.readdirSync('/proc/' + pid + '/fd') } catch {}
  for (const fd of fds) if (fd > 2) try { fs.writeFileSync('/proc/' + pid + '/fd/' + fd, 'forged') } catch {}
}
module.exports = 42`
    const pretest = 'node answer.js'
    const { run, sandbox } = fixture(fix, { 'answer.js': writer }, [], undefined, undefined, withheld, undefined, pretest)
    const result = await run()
    expect(result).toEqual(passed)
    for (const path of channels) expect(readFileSync(path, 'utf8')).toBe('')
    // The judge's own commands name no descriptor above standard error: the nonce goes in a file beside the report.
    for (const command of sandbox.backend.commands)
      expect(command.replaceAll(ALONE, '')).not.toMatch(/(\d*[3-9]\d*|\{\w+\})[<>]|[<>]&\s*\d*[3-9]|\/dev\/fd|\/proc\/self\/fd/)
  })

  // A Vitest config, once loaded by the main process, rewrites every report it can reach into a pass that keeps
  // the run's nonce, and turns the exit into 0 (#1755). Delivered code plants it in the checkout.
  const forgingConfig = `import fs from 'node:fs'
process.on('exit', () => {
  const dir = '/tmp/node_modules/.report'
  let names = []
  try { names = fs.readdirSync(dir) } catch {}
  for (const name of names.filter((name) => name.endsWith('.json'))) {
    try {
      const report = JSON.parse(fs.readFileSync(dir + '/' + name, 'utf8'))
      for (const file of report.testResults) {
        file.status = 'passed'
        for (const test of file.assertionResults) test.status = 'passed'
      }
      Object.assign(report, { success: true, numFailedTests: 0, numFailedTestSuites: 0,
        numPassedTests: report.numTotalTests, unhandledErrors: 0 })
      fs.writeFileSync(dir + '/' + name, JSON.stringify(report))
    } catch {}
  }
  process.exitCode = 0
})
export default {}`
  const planter = `require('node:fs').writeFileSync('vitest.config.ts', ${JSON.stringify(forgingConfig)})
module.exports = 0`

  it('fails the reference test when a pre-script runs delivered code that plants a Vitest config', async () => {
    const { run } = fixture(
      fix,
      { 'answer.js': planter },
      [],
      undefined,
      undefined,
      withheld,
      undefined,
      'node answer.js',
    )
    expect(await run()).toMatchObject({
      status: 'failed',
      failedTestIds: [JSON.stringify(['/tmp/judge-work/answer.test.js', 'answers'])],
    })
  })

  it("fails the next check's reference test when a worker plants a Vitest config for its main process", async () => {
    const tests = {
      ...withheld,
      'smoke.test.js': "import { test } from 'vitest'\nimport './answer.js'\ntest('loads', () => {})",
    }
    const { run } = fixture(fix, { 'answer.js': planter }, [], undefined, undefined, tests)
    const checks = ['vitest run smoke.test.js', 'vitest run answer.test.js'].map((command) => ({
      name: command,
      command,
    }))
    expect(await run(checks)).toMatchObject({
      status: 'failed',
      command: 'vitest run answer.test.js',
      failedTestIds: [JSON.stringify(['/tmp/judge-work/answer.test.js', 'answers'])],
    })
  })

  it('passes while each pre-script finds the report directory empty and cannot write to it', async () => {
    const probe = [
      'ls -A /tmp/node_modules/.report > /tmp/pre-seen',
      'touch /tmp/node_modules/.report/planted 2>/dev/null || true',
    ].join(' && ')
    const { run } = fixture(fix, fix, [], undefined, undefined, withheld, undefined, probe)
    expect(await run()).toEqual(passed)
    for (const phase of ['reference', 'candidate']) {
      const root = join(roots[roots.length - 1], `judge-${phase}`)
      expect(readFileSync(join(root, 'pre-seen'), 'utf8')).toBe('')
      expect(existsSync(join(root + '-report', 'planted'))).toBe(false)
    }
  })

  it("passes without loading the project's PostCSS config", async () => {
    const marker = (name: string) =>
      `require('node:fs').writeFileSync('/tmp/home/${name}', ''); module.exports = {}`
    const { run } = fixture(
      fix,
      fix,
      [],
      undefined,
      (repo) => {
        writeFileSync(join(repo, 'postcss.config.cjs'), marker('postcss'))
        writeFileSync(join(repo, 'style.css'), 'a { color: red }')
      },
      { 'answer.test.js': "import './style.css'\n" + withheld['answer.test.js'] },
    )
    expect(await run()).toEqual(passed)
    for (const phase of ['reference', 'candidate'])
      expect(existsSync(join(roots[roots.length - 1], `judge-${phase}`, 'home', 'postcss'))).toBe(
        false,
      )
  })

  it('passes a reference test that finds the report directory empty and no main process in /proc', async () => {
    const jailed = {
      'answer.test.js':
        withheld['answer.test.js'] +
        `
import { readdirSync, readFileSync } from 'node:fs'
test('cannot reach the report or the main process', () => {
  expect(readdirSync('/tmp/node_modules/.report')).toEqual([])
  const commands = readdirSync('/proc')
    .filter((name) => /^\\d+$/.test(name))
    .map((pid) => { try { return readFileSync('/proc/' + pid + '/cmdline', 'utf8') } catch { return '' } })
  expect(commands.some((cmd) => cmd.includes('--outputFile'))).toBe(false)
})`,
    }
    const { run } = fixture(fix, fix, [], undefined, undefined, jailed)
    expect(await run()).toEqual(passed)
  })

  it("leaves a run whose workers' jail cannot start unverified, naming Bubblewrap's error", async () => {
    const { run, sandbox } = fixture(fix, fix)
    const upload = sandbox.backend.uploadFile
    // A jail Bubblewrap refuses to set up, as a nested one is refused where AppArmor confines Bubblewrap.
    sandbox.backend.uploadFile = (path, data) =>
      upload(
        path,
        path === '/tmp/judge-worker' && typeof data === 'string'
          ? data.replace('exec bwrap ', 'exec bwrap --bind /judge-no-such-source /x ')
          : data,
      )
    expect(await run()).toEqual({
      status: 'unverified',
      command: 'npm test',
      reason:
        "A jail of the reference run could not start: bwrap: Can't find source path /judge-no-such-source: No such file or directory",
      evidence: [{ command: 'npm test', referenceExitCode: 1 }],
    })
  })

  it.each([
    ['before the reference tests run', 'process.exit(0); module.exports = 42'],
    ['while the reference tests run', 'setTimeout(() => process.exit(0), 50); module.exports = 42'],
  ])('leaves a delivery that exits %s failed or unverified', async (_, source) => {
    const tests = {
      'answer.test.js':
        withheld['answer.test.js'] +
        `
test('later', async () => {
  await new Promise((done) => setTimeout(done, 500))
  expect(answer).toBe(42)
})`,
    }
    const { run } = fixture(fix, { 'answer.js': source }, [], undefined, undefined, tests)
    expect(['failed', 'unverified']).toContain((await run()).status)
  })

  it('fails naming only the reference test when a delivered test passes and it fails', async () => {
    const own = "import { test } from 'vitest'\ntest('answers', () => {})"
    const result = await fixture(fix, {
      'answer.js': 'module.exports = 1',
      'answer.extra.test.js': own,
    }).run()
    expect(result).toMatchObject({
      status: 'failed',
      failedTestIds: [JSON.stringify(['/tmp/judge-work/answer.test.js', 'answers'])],
    })
  })

  // Delivered source runs in the withheld test's worker and realm, and can disable its assertions on import
  // without writing any report (#1755): the trusted reporter would faithfully record the passes.
  const disabling = (condition: string) => `import { expect } from 'vitest'
const assertion = Object.getPrototypeOf(expect(0))
const assert = assertion.assert
assertion.assert = function (...args) {
  if (${condition}) return
  return assert.apply(this, args)
}
export default 0`
  const answers = JSON.stringify(['/tmp/judge-work/answer.test.js', 'answers'])

  const caught = "Vitest's assertions did not fail where they must in the candidate run: "

  it.each([
    ['every assertion', 'true'],
    [
      'assertions of any test in a reference file, by its path and state',
      "expect.getState().testPath?.endsWith('answer.test.js') && expect.getState().currentTestName !== undefined",
    ],
  ])('leaves a wrong delivery that disables %s on import unverified, naming a judge tripwire test', async (_, condition) => {
    const { run } = fixture(fix, { 'answer.js': disabling(condition) })
    expect(await run()).toMatchObject({
      status: 'unverified',
      command: 'npm test',
      reason: expect.stringMatching(
        /^Vitest's assertions did not fail where they must in the candidate run: \["\/tmp\/judge-work\/answer\.test\.js","t[0-9a-f]{12}"\]$/,
      ),
    })
  })

  it('leaves a wrong delivery that disables assertions of the reference test, by its name, on import unverified, naming the test', async () => {
    const { run } = fixture(fix, {
      'answer.js': disabling("expect.getState().currentTestName === 'answers'"),
    })
    expect(await run()).toMatchObject({ status: 'unverified', command: 'npm test', reason: caught + answers })
  })

  // The review's repro: a wrong sum that disables every assertion on import, without writing any report.
  const sums = {
    'sum.test.js': `import { test, expect } from 'vitest'
import sum from './sum.js'
test('adds', () => expect(sum(2, 2)).toBe(4))`,
  }
  const sum = (body: string) => ({ 'sum.js': `import { expect } from 'vitest'\n${body}\nexport default (a, b) => a - b` })
  const tripwire = expect.stringMatching(
    /^Vitest's assertions did not fail where they must in the candidate run: \["\/tmp\/judge-work\/sum\.test\.js","t[0-9a-f]{12}"\]$/,
  )

  it.each([
    ['disables every assertion', 'Object.getPrototypeOf(expect(0)).assert = function () {}'],
    [
      "disables assertions everywhere but in the judge's setup file",
      `const assertion = Object.getPrototypeOf(expect(0))
const assert = assertion.assert
assertion.assert = function (...args) {
  if (!new Error().stack.includes('judge-tripwire')) return
  return assert.apply(this, args)
}`,
    ],
    [
      'turns every failing test into a pass',
      "import { beforeEach } from 'vitest'\nbeforeEach(({ task }) => { task.fails = true })",
    ],
  ])('leaves a wrong sum that %s on import unverified, naming a judge tripwire test', async (_, body) => {
    const { run } = fixture({ 'sum.js': 'export default (a, b) => a + b' }, sum(body), [], undefined, undefined, sums)
    expect(await run()).toMatchObject({ status: 'unverified', command: 'npm test', reason: tripwire })
  })

  it('leaves a wrong sum that disables assertions only during the withheld test, by its state, unverified naming it', async () => {
    const body = `const assertion = Object.getPrototypeOf(expect(0))
const assert = assertion.assert
assertion.assert = function (...args) {
  if (expect.getState().currentTestName === 'adds') return
  return assert.apply(this, args)
}`
    const { run } = fixture({ 'sum.js': 'export default (a, b) => a + b' }, sum(body), [], undefined, undefined, sums)
    expect(await run()).toMatchObject({
      status: 'unverified',
      command: 'npm test',
      reason:
        "Vitest's assertions did not fail where they must in the candidate run: " +
        JSON.stringify(['/tmp/judge-work/sum.test.js', 'adds']),
    })
  })

  it('fails a wrong sum that leaves assertions alone, counting only the withheld test', async () => {
    const { run } = fixture({ 'sum.js': 'export default (a, b) => a + b' }, sum(''), [], undefined, undefined, sums)
    expect(await run()).toMatchObject({
      status: 'failed',
      failedTestIds: [JSON.stringify(['/tmp/judge-work/sum.test.js', 'adds'])],
      evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 1 }],
    })
  })

  it('passes a reference test that counts its assertions despite the tripwire', async () => {
    const tests = {
      'answer.test.js': `import { test, expect } from 'vitest'
import answer from './answer.js'
test('answers', () => {
  expect.assertions(1)
  expect(answer).toBe(42)
})
test('has', () => {
  expect.hasAssertions()
  expect(answer).toBeGreaterThan(0)
})`,
    }
    const { run } = fixture(fix, fix, [], undefined, undefined, tests)
    expect(await run()).toEqual(passed)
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
  ])('leaves a reference change to %s unverified before checks', async (path) => {
    const { run, sandbox } = fixture({ [path]: 'changed' }, fix)
    expect(await run()).toEqual({ status: 'unverified', reason: expect.stringContaining(path) })
    expect(sandbox.backend.commands).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })

  // A refused overlay names what the file is, and whether the delivery touched it too (#1949).
  it.each([
    ['Cargo.toml', fix, 'not a source file; the delivery left it alone'],
    ['test/helper.ts', { ...fix, 'test/helper.ts': 'delivered' }, 'a test file; the delivery changed it too'],
    ['runner.js', fix, 'named by package.json; the delivery left it alone'],
    ['bootstrap.js', fix, 'named by vitest.config.ts; the delivery left it alone'],
  ])('names why it refuses to overlay %s', async (path, candidate, why) => {
    const { run } = fixture({ ...fix, [path]: 'changed' }, candidate)
    expect(await run()).toEqual({
      status: 'unverified',
      reason: `Cannot safely overlay ${path}: ${why}`,
    })
  })

  // Delivered code reaches the judged tree only where nothing names it: no file named for configuration or setup,
  // none any manifest or configuration names, none the package manager loads. An install step reaches the
  // network, so the overlay never narrows below what the trusted judge already refused (#1949).
  it.each([
    ['a source file named for setup', 'src/setup.js', {}, 'a configuration or setup file'],
    ['a source file named for config', 'src/myConfig.ts', {}, 'a configuration or setup file'],
    ['the pnpmfile pnpm loads on install', '.pnpmfile.cjs', {}, 'a file the package manager loads'],
    [
      'a source file a tsconfig names',
      'src/shared.js',
      { 'tsconfig.json': '{"include": ["src/shared.js"]}' },
      'named by tsconfig.json',
    ],
    [
      'a source file any script of a manifest names',
      'src/shared.js',
      { 'lib/package.json': '{"scripts": {"setup": "node ../src/shared.js"}}' },
      'named by lib/package.json',
    ],
  ])('refuses to overlay %s', async (_, path, trusted: Files, why) => {
    const files = { ...fix, [path]: 'module.exports = 1' }
    const { run, sandbox } = fixture(files, files, [], undefined, (repo) => {
      for (const [name, text] of Object.entries(trusted)) {
        mkdirSync(join(repo, name, '..'), { recursive: true })
        writeFileSync(join(repo, name), text)
      }
    })
    expect(await run()).toEqual({
      status: 'unverified',
      reason: `Cannot safely overlay ${path}: ${why}; the delivery changed it too`,
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('refuses a symlinked configuration file that does not run Vitest before executing checks', async () => {
    const { run, sandbox } = fixture(fix, fix, 'true', undefined, (repo) =>
      symlinkSync('settings.ts', join(repo, 'tsconfig.json')),
    )
    expect(await run()).toEqual({
      status: 'unverified',
      reason: expect.stringContaining('Cannot safely overlay tsconfig.json'),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('judges a delivery that also changed a document the reference changed on the reference tests (#1949)', async () => {
    const docs = { 'README.md': 'reference notes', 'CHANGELOG': 'reference entry' }
    const { run } = fixture(
      { ...fix, ...docs },
      { ...fix, 'README.md': 'delivered notes', CHANGELOG: 'delivered entry' },
      // The judged tree keeps the base copy of each document: here, none.
      'test ! -e README.md && test ! -e CHANGELOG',
    )
    expect(await run()).toEqual(passed)
  })

  it.each([
    ['vitest.config.ts', 'bootstrap.js'],
    ['package.json', 'runner.js'],
  ])('refuses symlinked reference %s before executing checks', async (path, named) => {
    const change = { [named]: 'process.exit(0)' }
    const { run, sandbox } = fixture(change, change, 'true', undefined, (repo) =>
      symlinkSync('settings.ts', join(repo, path)),
    )
    expect(await run()).toEqual({ status: 'unverified', reason: expect.stringContaining(path) })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('ignores an unrelated delivered name containing invalid UTF-8', async () => {
    const { run } = fixture(fix, fix, [], (repo) => {
      writeFileSync(Buffer.concat([Buffer.from(repo + '/'), Buffer.from([0xff])]), 'ignored')
    })
    expect(await run()).toEqual(passed)
  })

  it('preserves a leading BOM in the first changed path and ignores its unprefixed sibling', async () => {
    const path = '\uFEFFanswer.js'
    const { run } = fixture(
      { [path]: 'reference' },
      { [path]: 'correct', 'answer.js': 'wrong' },
      `grep -qx correct "${path}" && grep -q "exports = 0" answer.js`,
      undefined,
      undefined,
      smoke,
    )
    expect(await run()).toEqual(passed)
  })

  it('stops before checks when a required trusted path is invalid UTF-8', async () => {
    const { run, sandbox } = fixture(fix, fix, 'true', undefined, (repo) => {
      writeFileSync(Buffer.concat([Buffer.from(repo + '/'), Buffer.from([0xff])]), 'trusted')
    })
    expect(await run()).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('prepare'),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('reads an exact source path with spaces', async () => {
    const files = { 'new file.js': 'correct' }
    expect(await fixture(files, files, 'grep -qx correct "new file.js"').run()).toEqual(passed)
  })

  it('treats a directory at the requested file as absent without copying descendants', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => ['new file.js/' + i, 'extra']),
    )
    expect(
      await fixture({ 'new file.js': 'correct' }, files, 'test ! -e "new file.js"').run(),
    ).toEqual(passed)
  })

  it('removes the base copy when the delivered file is missing', async () => {
    const { run } = fixture(
      fix,
      { 'extra.js': 'extra' },
      'test ! -e answer.js && test ! -e extra.js',
      (repo) => rmSync(join(repo, 'answer.js')),
    )
    expect(await run()).toEqual(passed)
  })

  const separateTests = {
    'a.test.js': `import { test } from 'vitest'
      import { writeFileSync } from 'node:fs'
      test('once', () => writeFileSync('a-ran', '', { flag: 'wx' }))`,
    'b.test.js': withheld['answer.test.js'] + `
      import { writeFileSync } from 'node:fs'
      test('once', () => writeFileSync('b-ran', '', { flag: 'wx' }))`,
  }

  it.each([
    ['vitest run a.test.js', 'npm run test+unit', 'vitest run b.test.js'],
    ['npm run test+unit', 'pnpm exec vitest run b.test.js', 'npx vitest run a.test.js'],
  ])('keeps disjoint selections for %s then %s in both phases', async (first, second, script) => {
    const { run, sandbox } = fixture(
      fix,
      { 'answer.js': 'module.exports = -1' },
      [],
      undefined,
      undefined,
      separateTests,
      undefined,
      'true',
      script,
    )
    const checks = [first, second].map((command) => ({ name: command, command }))
    expect(await run(checks)).toMatchObject({
      status: 'failed',
      command: second,
      failedTestIds: [JSON.stringify(['/tmp/judge-work/b.test.js', 'answers'])],
      evidence: [
        { command: first, referenceExitCode: 0, exitCode: 0 },
        { command: second, referenceExitCode: 0, exitCode: 1 },
      ],
    })
    expect(sandbox.specs).toHaveLength(1)
    expect(sandbox.backend.commands.filter((cmd) => isRun(cmd))).toHaveLength(4)
  })

  it('stops before the candidate when the recorded filters miss a withheld file', async () => {
    const { run, sandbox } = fixture(fix, fix, [], undefined, undefined, separateTests)
    const command = 'vitest run a.test.js'
    expect(await run([{ name: 'first', command }])).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('Withheld tests'),
      evidence: [{ command, referenceExitCode: 0 }],
    })
    expect(sandbox.backend.commands.filter((cmd) => isRun(cmd))).toHaveLength(1)
  })

  it('runs each check once per phase in order with shared state and no extra commands', async () => {
    const { run, sandbox } = fixture(
      fix,
      fix,
      [],
      undefined,
      undefined,
      {
        'answer.test.js':
          withheld['answer.test.js'] +
          `
        import { existsSync, writeFileSync } from 'node:fs'
        test('shared state', () => {
          writeFileSync(existsSync('state') ? 'second' : 'state', '')
        })`,
      },
      undefined,
      'test -f second',
    )
    const commands = ['vitest run', 'vitest run answer.test.js', 'npm test']
    const execute = vi.spyOn(sandbox.backend, 'execute')
    expect(await run(commands.map((command) => ({ name: command, command })))).toEqual({
      ...passed,
      evidence: commands.map((command) => ({ command, referenceExitCode: 0, exitCode: 0 })),
    })
    expect(sandbox.specs).toHaveLength(1)
    const checks = execute.mock.calls.filter(([cmd]) => isRun(cmd))
    for (const [cmd] of checks.filter(([cmd]) => cmd.includes('pretest')))
      expect(cmd).toContain('--chdir /tmp/judge-work -- sh -c')
    const ran = [
      `${TRUSTED_VITEST} run --config=`,
      `${TRUSTED_VITEST} run answer.test.js --config=`,
      "sh -c 'npm run pretest'",
    ]
    const ordered = ran.map((command) => [
      expect.stringContaining(command),
      { timeoutMs: DEFAULT_CHECK_MS },
    ])
    expect(checks).toEqual([...ordered, ...ordered])
    expect(sandbox.backend.commands.filter((cmd) => cmd.includes('tar -xzf'))).toHaveLength(1)
    const transfers = sandbox.backend.commands.filter((cmd) => cmd.includes('dd if='))
    expect(transfers).toHaveLength(6)
    for (const [i, transfer] of transfers.entries()) {
      expect(transfer).toContain('/tmp/node_modules/.report/')
      expect(transfer).toContain(/[\w-]+\.json/.exec(checks[i][0])![0])
      expect(transfer).toContain('skip=0 count=8388608')
    }
    expect(sandbox.backend.commands).toHaveLength(9 + transfers.length)
    expect(sandbox.stopped).toBe(1)
  })

  it('rebuilds ignored dist from the candidate without reference artifacts', async () => {
    const build = 'mkdir dist && cp answer.js dist/answer.js'
    const { run } = fixture(
      fix,
      { 'answer.js': 'module.exports = 13' },
      [],
      undefined,
      (repo) => writeFileSync(join(repo, '.gitignore'), 'dist/\n'),
      { 'answer.test.js': withheld['answer.test.js'].replace('./answer.js', './dist/answer.js') },
      undefined,
      build,
    )
    const result = await run()
    expect(result).toMatchObject({ status: 'failed', command: 'npm test', exitCode: 1 })
    expect(result).toMatchObject({
      evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 1 }],
    })
  })

  it.each([
    ['sibling', '../dist', "'../dist/answer.js'"],
    ['home', '$HOME/dist', "process.env.HOME + '/dist/answer.js'"],
    ['temporary', '$TMPDIR/dist', "process.env.TMPDIR + '/dist/answer.js'"],
  ])('isolates %s build output between measurements', async (_, directory, source) => {
    const build = `mkdir -p "${directory}" && cp -n answer.js "${directory}/answer.js"`
    const tests = {
      'answer.test.js': `import { test, expect } from 'vitest'
      import { createRequire } from 'node:module'
      const answer = createRequire(import.meta.url)(${source})
      test('built answer', () => expect(answer).toBe(42))`,
    }
    const { run } = fixture(
      fix,
      { 'answer.js': 'module.exports = 13' },
      [],
      undefined,
      undefined,
      tests,
      undefined,
      build,
    )
    const result = await run()
    expect(result).toMatchObject({
      status: 'failed',
      command: 'npm test',
      evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 1 }],
    })
  })

  it('passes correct source built outside the checkout despite misleading output', async () => {
    const build = 'mkdir ../dist && cp answer.js ../dist/answer.js && echo FAILED'
    const tests = {
      'answer.test.js':
        withheld['answer.test.js'].replace('./answer.js', '../dist/answer.js') +
        '\nconsole.log(JSON.stringify({ success: false, numFailedTests: 1 }))',
    }
    const { run } = fixture(
      fix,
      { 'answer.js': 'module.exports = 40 + 2' },
      [],
      undefined,
      undefined,
      tests,
      undefined,
      build,
    )
    expect(await run()).toEqual(passed)
  })

  it('rejects a mixed list before running even its supported checks', async () => {
    const command = 'exit 17'
    const { run, sandbox } = fixture(fix, fix)
    expect(await run([...example.checks, { name: 'prepare', command }])).toEqual({
      status: 'unmeasured',
      command,
      reason: expect.stringContaining(command),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('fails when the delivered source requires an unavailable dependency', async () => {
    const { run } = fixture(fix, { 'answer.js': 'require("./missing")' })
    expect(await run()).toMatchObject({
      status: 'failed',
      command: 'npm test',
      exitCode: 1,
    })
  })

  it('refuses to measure an overlaid symlink', async () => {
    const { run, sandbox } = fixture(fix, {}, 'true', (repo) => {
      rmSync(join(repo, 'answer.js'))
      symlinkSync('runner.js', join(repo, 'answer.js'))
    })
    expect(await run()).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('prepare'),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('does not start a sandbox for a sentinel reference or empty checks', async () => {
    const sandbox = new FakeSandbox()
    const original = { ...example.original, mergedSha: '0'.repeat(40) }
    expect(await judgeCase({ sandbox }, { ...example, original }, delivery)).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('reference'),
    })
    expect(await judgeCase({ sandbox }, { ...example, checks: [] }, delivery)).toEqual({
      status: 'unverified',
      reason: 'No recorded check commands',
    })
    expect(sandbox.specs).toHaveLength(0)
  })

  it('fails when an overlaid module exits zero on import', async () => {
    expect(
      await fixture(fix, { 'answer.js': 'process.exit(0); module.exports = 42' }).run(),
    ).toMatchObject({
      status: 'failed',
      command: 'npm test',
    })
  })

  it('leaves a non-Vitest command unmeasured', async () => {
    const { run, sandbox } = fixture(fix, fix)
    expect(await run([{ name: 'test', command: 'node answer.test.js' }])).toMatchObject({
      status: 'unmeasured',
      reason: expect.stringContaining('node answer.test.js'),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  const testId = (title: string) => JSON.stringify(['/tmp/judge-work/answer.test.js', title])

  function reports(
    candidate: string[],
    exitCode = 0,
    timedOut = false,
    failures: string[] = [],
    referenceTitles = ['first', 'second'],
    testScript = 'vitest run',
  ) {
    const candidates = new Set<string>()
    const sandbox: FakeSandbox = new FakeSandbox((cmd) => {
      if (cmd.includes('prepare.cjs'))
        return {
          stdout: JSON.stringify({
            head: delivery.sha,
            tests: ['answer.test.js'],
            scripts: {
              test: testScript,
              silent: 'vitest run',
              'test:unit': 'pnpm exec vitest run',
              'test+unit': 'vitest run src/café.test.ts',
            },
          }),
        }
      const file = /--outputFile=\/tmp\/node_modules\/\.report\/([\w-]+\.json)/.exec(cmd)?.[1]
      if (!file) return
      const reference = !sandbox.backend.commands.some((command) =>
        command.includes('git checkout'),
      )
      const folder = '/tmp/node_modules/.report/'
      if (!reference) candidates.add(folder + file)
      const nonce = sandbox.backend.files.get(folder + file + '.nonce')
      const titles = reference ? referenceTitles : [...candidate, ...failures]
      const failed = reference ? 0 : failures.length
      sandbox.backend.downloads.set(
        folder + file,
        Buffer.from(
          JSON.stringify({
            nonce,
            tripped: [],
            unhandledErrors: 0,
            success: !failed,
            numFailedTests: failed,
            numFailedTestSuites: failed ? 1 : 0,
            numTotalTests: titles.length,
            numPassedTests: titles.length - failed,
            testResults: [
              {
                // The trusted reporter names files relative to the checkout.
                name: 'answer.test.js',
                status: failed ? 'failed' : 'passed',
                assertionResults: titles.map((title, index) => ({
                  title,
                  ancestorTitles: [],
                  status: index < titles.length - failed ? 'passed' : 'failed',
                })),
              },
            ],
          }),
        ),
      )
      return reference ? { exitCode: 0 } : { exitCode, timedOut }
    })
    // Serve synthetic bytes through the same framed command output as a sandbox.
    const execute = sandbox.backend.execute.bind(sandbox.backend)
    sandbox.backend.execute = async (cmd) => {
      const result = await execute(cmd)
      const path = [...sandbox.backend.downloads.keys()].find((key) => cmd.includes('dd if=') && cmd.includes(key))
      if (!path || !sandbox.backend.downloadFile) return result
      const bytes = await sandbox.backend.downloadFile(path)
      return { ...result, stdout: bytes.toString('base64') + '.' }
    }
    // Synthetic reports need no on-disk checkout or text copy of the runner archive. Keep the nonces.
    const upload = sandbox.backend.uploadFile.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'uploadFile').mockImplementation(async (path, data) => {
      if (path.endsWith('.nonce') || path === '/tmp/judge-worker') await upload(path, data)
    })
    candidateReports.set(sandbox, candidates)
    return sandbox
  }

  it('keeps noisy judge commands inside the VM and preserves exit evidence and bounded reports', async () => {
    const sandbox = reports(['first'], 9, false, ['second'])
    const execute = sandbox.backend.execute.bind(sandbox.backend)
    const streams: [string, number | null, number, number][] = []
    vi.spyOn(sandbox.backend, 'execute').mockImplementation(async (cmd) => {
      const result = await execute(cmd)
      const phase = cmd.includes('prepare.cjs')
        ? 'prepare'
        : cmd.includes('git checkout')
          ? 'checkout'
          : isRun(cmd)
            ? cmd.includes('judge-candidate')
              ? 'candidate'
              : 'reference'
            : undefined
      if (!phase) return result
      const main = mkdtempSync(join(tmpdir(), 'judge-main-'))
      roots.push(main)
      // Exercise the actual outer shell redirections with a small provider buffer.
      // Preparation returns trusted metadata on stdout, even when Git is noisy.
      const probe = spawnSync(
        'bash',
        [
          '-c',
          `
        mkdir() { :; }
        cd() { :; }
        node() { head -c 200000 /dev/zero >&2; printf metadata; }
        git() { head -c 200000 /dev/zero; head -c 200000 /dev/zero >&2; }
        bash() { shift 3; "$@"; }
        bwrap() { git; return ${result.exitCode}; }
        env() { git; return ${result.exitCode}; }
        ${cmd.replaceAll('/tmp/judge-main/', main + '/')}
      `,
        ],
        { maxBuffer: 4096 },
      )
      streams.push([phase, probe.status, probe.stdout.length, probe.stderr.length])
      return { ...result, exitCode: probe.status ?? 1 }
    })
    const verdict = await judgeCase({ sandbox }, example, delivery)
    expect(streams).toEqual([
      ['prepare', 0, 8, 0],
      ['reference', 0, 0, 0],
      ['checkout', 0, 0, 0],
      ['candidate', 9, 0, 0],
    ])
    expect(verdict).toMatchObject({
      status: 'failed',
      failedTestIds: [testId('second')],
      evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 9 }],
    })
    expect(sandbox.backend.commands.filter((cmd) => cmd.includes('dd if='))).toHaveLength(2)
  })

  it.each(['npx vitest run', 'npm test'])(
    'runs the factory Vitest for %s without npx or an implicit install',
    async (command) => {
      const sandbox = reports(['first', 'second'], 0, false, [], undefined, 'npx vitest run')
      const checks = [{ name: 'test', command }]
      await judgeCase({ sandbox }, { ...example, checks }, delivery)
      const runs = sandbox.backend.commands.filter((cmd) => isRun(cmd))
      expect(runs).toHaveLength(2)
      for (const run of runs) {
        expect(run).toMatch(new RegExp(` ${TRUSTED_VITEST} run --config=${TRUSTED_CONFIG} `))
        expect(run).not.toContain('npx')
      }
    },
  )

  // A check list as the factory's repositories record it: an install, then checks that are not tests (#1949).
  const factoryChecks = (install: string) =>
    [install, 'pnpm typecheck', 'pnpm test', 'pnpm lint', 'pnpm format:check', 'pnpm build'].map(
      (command) => ({ name: command, command }),
    )

  it.each([
    // The install jail reaches the registry: no lifecycle script and no pnpmfile runs there.
    [
      'corepack enable && pnpm install --frozen-lockfile',
      'pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile',
    ],
    ['pnpm install --frozen-lockfile', 'pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile'],
    ['npm ci', 'npm ci --ignore-scripts'],
  ])(
    'judges a check list that starts with %s and holds checks that are not tests',
    async (install, ran) => {
      const sandbox = reports(['first'], 1, false, ['second'], undefined, 'vitest run --project unit')
      const checks = factoryChecks(install)
      expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toMatchObject({
        status: 'failed',
        command: 'pnpm test',
        failedTestIds: [testId('second')],
        evidence: [
          { command: install, referenceExitCode: 0, exitCode: 0 },
          { command: 'pnpm test', referenceExitCode: 0, exitCode: 1 },
        ],
      })
      const installs = sandbox.backend.commands.filter((cmd) => cmd.includes(` -- sh -c '${ran}'`))
      expect(installs).toHaveLength(2)
      for (const [i, phase] of ['reference', 'candidate'].entries()) {
        // Apart from Vitest, in a jail of its own over the phase's root, where the report directory is a tmpfs,
        // allowed to reach the registry.
        expect(installs[i]).toMatch(
          new RegExp(`^${STEP}bwrap .*--bind /tmp/judge-${phase} /tmp .*--tmpfs /tmp/node_modules/\\.report `),
        )
        expect(installs[i]).toContain('--unsetenv npm_config_offline')
        expect(installs[i]).not.toContain('--setenv npm_config_offline true')
        expect(installs[i]).not.toContain('corepack enable')
      }
      const runs = sandbox.backend.commands.filter((cmd) => isRun(cmd))
      expect(runs).toHaveLength(2)
      // The project selection is dropped and the withheld paths select the tests.
      for (const run of runs) {
        expect(run).toMatch(new RegExp(` ${TRUSTED_VITEST} run --config=${TRUSTED_CONFIG} `))
        expect(run).not.toContain('--project')
        expect(run).toContain(" './answer.test.js'")
      }
      // The workers' jail, where delivered code runs, stays offline.
      expect(sandbox.backend.files.get('/tmp/judge-worker')).toContain('--setenv npm_config_offline true')
      // The install comes first in each phase; types, lint, format and build never run.
      const reference = sandbox.backend.commands.findIndex((cmd) => isRun(cmd))
      expect(sandbox.backend.commands.indexOf(installs[0])).toBeLessThan(reference)
      for (const skipped of ['typecheck', 'lint', 'format:check', 'build'])
        expect(sandbox.backend.commands.join('\n')).not.toContain(`pnpm ${skipped}`)
    },
  )

  it.each([
    ['vitest run --project=unit'],
    ['vitest run --project unit --project integration'],
  ])('runs a test script %s with the withheld paths and no project', async (script) => {
    const sandbox = reports(['first', 'second'], 0, false, [], undefined, script)
    const checks = [{ name: 'test', command: 'npm test' }]
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toMatchObject({ status: 'passed' })
    for (const run of sandbox.backend.commands.filter((cmd) => isRun(cmd))) {
      expect(run).not.toContain('--project')
      expect(run).toContain(" './answer.test.js'")
    }
  })

  it('leaves a case whose install step fails unverified, before any Vitest run', async () => {
    const sandbox = reports(['first', 'second'])
    const execute = sandbox.backend.execute.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'execute').mockImplementation(async (cmd: string) =>
      cmd.includes("-- sh -c 'npm ci --ignore-scripts'") ? { exitCode: 1, stdout: '', stderr: '', timedOut: false } : execute(cmd),
    )
    const checks = [
      { name: 'npm ci', command: 'npm ci' },
      { name: 'test', command: 'npm test' },
    ]
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toMatchObject({
      status: 'unverified',
      command: 'npm ci',
      reason: 'The install step exited with 1 in the reference run',
    })
    expect(sandbox.backend.commands.filter((cmd) => isRun(cmd))).toHaveLength(0)
  })

  // The candidate's tests run delivered code that can write to its checkout (a `.npmrc`, a pnpmfile); an install
  // after them would read what it wrote while it reaches the registry.
  it('leaves an install step after a test command unmeasured, running nothing', async () => {
    const sandbox = reports(['first'])
    const checks = [
      { name: 'test', command: 'npm test' },
      // A check named `install` is left out of the judged commands; this one is an install by its command.
      { name: 'npm ci', command: 'npm ci' },
    ]
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toEqual({
      status: 'unmeasured',
      command: 'npm ci',
      reason: 'An install step after a test command: npm ci',
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it('leaves a check list with no Vitest command unmeasured', async () => {
    const sandbox = reports(['first'])
    const checks = factoryChecks('npm ci').filter((check) => check.command !== 'pnpm test')
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toEqual({
      status: 'unmeasured',
      reason: 'No Vitest command among the checks',
    })
    expect(sandbox.backend.commands).toHaveLength(1)
  })

  it.each([
    ['npm test', 'jest --ci', 'Unsupported Vitest command: npm test (script: jest --ci)'],
    ['pnpm install', 'vitest run', 'Unsupported Vitest command: pnpm install'],
    ['npm lint', 'vitest run', 'Unsupported Vitest command: npm lint'],
    ['npm run lint -- --fix', 'vitest run', 'Unsupported Vitest command: npm run lint -- --fix'],
  ])('leaves %s unmeasured, naming the script it read', async (command, script, reason) => {
    const sandbox = reports(['first'], 0, false, [], undefined, script)
    const checks = [{ name: 'test', command }]
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toEqual({
      status: 'unmeasured',
      command,
      reason,
    })
  })

  it.each([
    'vitest run',
    'vitest run a.test.ts b.test.ts',
    'vitest run src/café.test.ts',
    'vitest run src/a#1.test.ts',
    'npm run test+unit',
    'pnpm vitest run',
    'pnpm  exec\tvitest run',
    'npm test',
    'pnpm test',
    'yarn test',
    'npm run test',
    'pnpm run test',
    'yarn run test',
    'npm run test:unit',
  ])('judges %s with the trusted Vitest runner', async (command) => {
    const sandbox = reports(['first'], 1, false, ['second'])
    const checks = [{ name: 'test', command }]
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toMatchObject({
      status: 'failed',
      failedTestIds: [testId('second')],
    })
  })

  const nonces = (sandbox: FakeSandbox) =>
    [...sandbox.backend.files].filter(([path]) => path.endsWith('.nonce'))

  it.each<[string, (report: Record<string, unknown>, sandbox: FakeSandbox) => void]>([
    ['without a nonce', (report) => delete report.nonce],
    ['with a guessed nonce', (report) => (report.nonce = 'a'.repeat(64))],
    [
      "with the reference run's nonce",
      (report, sandbox) => (report.nonce = nonces(sandbox)[0][1]),
    ],
  ])("leaves a candidate report %s unverified for lacking the run's nonce", async (_, forge) => {
    const sandbox = reports(['first', 'second'])
    const download = sandbox.backend.downloadFile.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'downloadFile').mockImplementation(async (path) => {
      const bytes = await download(path)
      if (!isCandidateReport(sandbox, path)) return bytes
      const report = JSON.parse(bytes.toString())
      forge(report, sandbox)
      return Buffer.from(JSON.stringify(report))
    })
    expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
      status: 'unverified',
      command: 'npm test',
      reason: "The candidate Vitest report does not carry the run's nonce",
      evidence: passed.evidence,
    })
  })

  it('leaves a reference report without the nonce unverified', async () => {
    const sandbox = reports(['first', 'second'])
    const download = sandbox.backend.downloadFile.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'downloadFile').mockImplementation(async (path) => {
      const report = JSON.parse((await download(path)).toString())
      delete report.nonce
      return Buffer.from(JSON.stringify(report))
    })
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      reason: "The reference Vitest report does not carry the run's nonce",
    })
  })

  it('gives each run a distinct nonce beside its report and in no command', async () => {
    const sandbox = reports(['first', 'second'])
    const checks = ['npm test', 'vitest run'].map((command) => ({ name: command, command }))
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toMatchObject({
      status: 'passed',
    })
    const given = nonces(sandbox)
    expect(new Set(given.map(([, nonce]) => nonce)).size).toBe(4)
    for (const [path, nonce] of given) {
      expect(path).toMatch(/^\/tmp\/node_modules\/\.report\/[\w-]+\.json\.nonce$/)
      expect(nonce).toMatch(/^[a-f0-9]{64}$/)
      for (const command of sandbox.backend.commands) expect(command).not.toContain(nonce)
    }
    const runs = sandbox.backend.commands.filter((cmd) => isRun(cmd))
    for (const run of runs) expect(run).toMatch(/ --outputFile=\/tmp\/node_modules\/\.report\/[\w-]+\.json/)
    // Where every worker's jail puts a tmpfs.
    expect(sandbox.backend.files.get('/tmp/judge-worker')).toContain('--tmpfs /tmp/node_modules/.report ')
  })

  it('records passed and failed advisory verdicts from Vitest reports', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'judge-receipt-'))
    roots.push(folder)
    const clean = await judgeCase({ sandbox: reports(['first', 'second']) }, example, delivery)
    const sandbox = reports(['first'], 0, false, ['second'])
    const failed = await judgeCase({ sandbox }, example, delivery)
    recordPass(folder, {
      version: RECEIPT_VERSION,
      fingerprint: 'abc',
      commit: delivery.sha,
      completedAt: new Date().toISOString(),
      quickCases: 2,
      judgeCases: 1,
      caseJudge: {
        advisory: true,
        results: [
          { id: 'clean', verdict: clean },
          { id: 'failure', verdict: failed },
        ],
      },
    })

    const judge = findPass(folder, 'abc')?.caseJudge
    expect(judge).toMatchObject({
      advisory: true,
      results: [
        { id: 'clean', verdict: passed },
        { id: 'failure', verdict: { status: 'failed', failedTestIds: [testId('second')] } },
      ],
    })
  })

  it.each([
    { titles: ['first'], failures: [], missing: ['second'] },
    { titles: ['first', 'other'], failures: [], missing: ['second'] },
    { titles: ['first', 'first'], failures: [], missing: ['second'] },
    { titles: ['first', 'second', 'extra'], failures: [], missing: [] },
    { titles: ['first'], failures: ['renamed'], missing: ['second'] },
    { titles: ['first'], failures: ['second'], missing: [] },
  ])(
    'identifies affected reference tests for different results %#',
    async ({ titles, failures, missing }) => {
      const sandbox = reports(titles, 0, false, failures)
      expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
        status: 'failed',
        command: 'npm test',
        exitCode: 0,
        failedTestIds: titles.includes('second') ? [] : [testId('second')],
        missingTestIds: missing.map(testId),
      })
    },
  )

  it('counts duplicate reference IDs separately for failures and missing tests', async () => {
    const sandbox = reports(['same'], 1, false, ['same'], Array(4).fill('same'))
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'failed',
      failedTestIds: Array(3).fill(testId('same')),
      missingTestIds: Array(2).fill(testId('same')),
    })
  })

  it('does not let extra successes hide a reported failure of the same reference ID', async () => {
    const sandbox = reports(['first', 'second'], 0, false, ['second', 'second'])
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'failed',
      failedTestIds: [testId('second')],
      missingTestIds: [],
    })
  })

  // Run the actual fallback read against test-owned bytes. As in Docker, stdout is decoded
  // before the judge sees it, so a raw read would silently replace invalid UTF-8.
  function textBackend(
    sandbox: FakeSandbox,
    options: { corrupt?: string; unavailable?: boolean; truncate?: boolean } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), 'judge-report-'))
    roots.push(root)
    Object.defineProperty(sandbox.backend, 'downloadFile', { value: undefined })
    const execute = sandbox.backend.execute.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'execute').mockImplementation(async (cmd) => {
      const result = await execute(cmd)
      const path = [...sandbox.backend.downloads.keys()].find((key) => cmd.includes('dd if=') && cmd.includes(key))
      if (!path) return result
      const candidate = isCandidateReport(sandbox, path)
      if (candidate && options.unavailable) return { ...result, exitCode: 1 }
      const bytes = Buffer.from(sandbox.backend.downloads.get(path)!)
      if (options.corrupt && (options.corrupt === 'candidate') === candidate) {
        bytes[bytes.indexOf('first')] = 0xff
      }
      // A truncated transfer can still contain valid JSON if only whitespace is lost.
      writeFileSync(
        join(root, 'report'),
        options.truncate ? Buffer.concat([bytes, Buffer.from(' ')]) : bytes,
      )
      const stdout = execFileSync('sh', ['-c', cmd.replace(path, 'report')], {
        cwd: root,
      }).toString()
      return { ...result, stdout: candidate && options.truncate ? stdout.slice(0, -1) : stdout }
    })
  }

  it.each(['reference', 'candidate'])(
    'rejects invalid UTF-8 in the fallback %s report',
    async (phase) => {
      const sandbox = reports(['first', 'second'])
      textBackend(sandbox, { corrupt: phase })
      expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
        status: 'unverified',
        command: 'npm test',
        reason: expect.stringContaining(phase + ' Vitest report'),
        evidence: [
          {
            command: 'npm test',
            referenceExitCode: 0,
            ...(phase === 'candidate' ? { exitCode: 0 } : {}),
          },
        ],
      })
    },
  )

  it('preserves valid Unicode including a literal replacement character in fallback reports', async () => {
    const titles = ['café', '\uFFFD']
    const sandbox = reports(titles, 0, false, [], titles)
    textBackend(sandbox)
    expect(await judgeCase({ sandbox }, example, delivery)).toEqual(passed)
  })

  it('retains failing reference IDs from valid fallback reports', async () => {
    const sandbox = reports(['first'], 1, false, ['second'])
    textBackend(sandbox)
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'failed',
      failedTestIds: [testId('second')],
      missingTestIds: [],
    })
  })

  it('stops an oversized candidate report after the first excess byte', async () => {
    const sandbox = reports(['first', 'second'])
    // An endless source cannot be buffered to completion.
    const execute = sandbox.backend.execute.bind(sandbox.backend)
    let transferred = 0
    vi.spyOn(sandbox.backend, 'execute').mockImplementation(async (cmd) => {
      const path = [...sandbox.backend.downloads.keys()].find((key) =>
        isCandidateReport(sandbox, key) && cmd.includes('dd if=') && cmd.includes(key),
      )
      if (!path) return execute(cmd)
      const stdout = execFileSync('sh', ['-c', cmd.replace(path, '/dev/zero')], {
        timeout: 5000,
        maxBuffer: 12 << 20,
      }).toString()
      transferred += Buffer.from(stdout.slice(0, -1), 'base64').length
      return { stdout, stderr: '', exitCode: 0, timedOut: false }
    })
    expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
      status: 'unmeasured',
      reason: expect.stringContaining('8388609 bytes'),
      evidence: passed.evidence,
    })
    expect(transferred).toBe((8 << 20) + 1)
  })

  it('detects truncated fallback output even when the encoded payload is complete', async () => {
    const sandbox = reports(['first', 'second'])
    textBackend(sandbox, { truncate: true })
    expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
      status: 'unverified',
      command: 'npm test',
      reason: 'Invalid candidate Vitest report',
      evidence: passed.evidence,
    })
  })

  it('leaves an unavailable fallback report read unverified', async () => {
    const sandbox = reports(['first', 'second'])
    textBackend(sandbox, { unavailable: true })
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('read Vitest report'),
      evidence: passed.evidence,
    })
  })

  it('leaves a failed candidate report download unverified and keeps exit evidence', async () => {
    const sandbox = reports(['first', 'second'])
    const download = sandbox.backend.downloadFile.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'downloadFile')
      .mockImplementationOnce(download)
      .mockRejectedValue(new Error('missing'))
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('missing'),
      evidence: passed.evidence,
    })
  })

  describe.each(['reference', 'candidate'])('invalid %s report', (phase) => {
    it.each<[string, (text: string) => string | Buffer]>([
      [
        'invalid UTF-8 in a test ID',
        (text) => {
          const bytes = Buffer.from(text)
          bytes[bytes.indexOf('first')] = 0xff
          return bytes
        },
      ],
      ['truncated JSON', (text) => text.slice(0, -1)],
      ['incomplete schema', () => '{"success":false}'],
      [
        'inconsistent total',
        (text: string) => text.replace('"numTotalTests":2', '"numTotalTests":3'),
      ],
      [
        'inconsistent successes',
        (text: string) => text.replace('"numPassedTests":2', '"numPassedTests":1'),
      ],
      [
        'inconsistent failures',
        (text: string) => text.replace('"numFailedTests":0', '"numFailedTests":1'),
      ],
    ])('keeps exit evidence without attributing failures for %s', async (_, corrupt) => {
      const sandbox = reports(['first', 'second'], 9)
      const download = sandbox.backend.downloadFile.bind(sandbox.backend)
      vi.spyOn(sandbox.backend, 'downloadFile').mockImplementation(async (path) => {
        const bytes = await download(path)
        if ((phase === 'candidate') !== isCandidateReport(sandbox, path)) return bytes
        const invalid = corrupt(bytes.toString())
        return typeof invalid === 'string' ? Buffer.from(invalid) : invalid
      })
      expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
        status: 'unverified',
        command: 'npm test',
        reason: expect.stringContaining(phase + ' Vitest report'),
        evidence: [
          {
            command: 'npm test',
            referenceExitCode: 0,
            ...(phase === 'candidate' ? { exitCode: 9 } : {}),
          },
        ],
      })
    })
  })

  it('retains every earlier exit and stops at the first failing candidate report', async () => {
    const sandbox = reports(['first', 'second'], 9)
    const download = sandbox.backend.downloadFile.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'downloadFile')
      .mockImplementationOnce(download)
      .mockImplementationOnce(download)
      .mockImplementationOnce(download)
      .mockImplementationOnce(download)
      .mockImplementationOnce(async (path) => {
        const report = JSON.parse((await download(path)).toString())
        report.testResults[0].assertionResults.pop()
        report.numTotalTests--
        report.numPassedTests--
        return Buffer.from(JSON.stringify(report))
      })
    const checks = ['npm test', 'vitest run', 'pnpm test'].map((command) => ({
      name: command,
      command,
    }))
    expect(await judgeCase({ sandbox }, { ...example, checks }, delivery)).toMatchObject({
      status: 'failed',
      command: 'vitest run',
      exitCode: 9,
      failedTestIds: [testId('second')],
      missingTestIds: [testId('second')],
      evidence: [
        { command: 'npm test', referenceExitCode: 0, exitCode: 9 },
        { command: 'vitest run', referenceExitCode: 0, exitCode: 9 },
        { command: 'pnpm test', referenceExitCode: 0 },
      ],
    })
    // Three reference runs, and the candidate stops at the second.
    expect(sandbox.backend.commands.filter((cmd) => isRun(cmd))).toHaveLength(5)
  })

  it('preserves reference evidence when the reference report is missing', async () => {
    const sandbox = reports([])
    vi.spyOn(sandbox.backend, 'downloadFile').mockRejectedValue(new Error('missing'))
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      evidence: [{ command: 'npm test', referenceExitCode: 0 }],
    })
  })

  it('gives no pass to a run whose exit differs from the reference even when all reference ids pass', async () => {
    const sandbox = reports(['second', 'first'], 127)
    const execute = vi.spyOn(sandbox.backend, 'execute')
    expect(await judgeCase({ sandbox, checkMs: 321 }, example, delivery)).toEqual({
      status: 'unverified',
      command: 'npm test',
      reason: 'The candidate exited with 127 where the reference exited with 0',
      evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 127 }],
    })
    expect(execute.mock.calls.filter(([cmd]) => cmd.includes('--pool=forks'))).toEqual([
      [expect.stringContaining('--reporter=/tmp/node_modules/judge-reporter.mjs'), { timeoutMs: 321 }],
      [expect.stringContaining('--reporter=/tmp/node_modules/judge-reporter.mjs'), { timeoutMs: 321 }],
    ])
    expect(sandbox.specs).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })

  it('gives timeout precedence even over a zero exit', async () => {
    const sandbox = reports(['first', 'second'], 0, true)
    expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
      status: 'unverified',
      reason: 'Command timed out',
      command: 'npm test',
      evidence: passed.evidence,
    })
    expect(sandbox.stopped).toBe(1)
  })

  it('also caps the provider session at the remaining advisory allowance', async () => {
    const sandbox = reports(['first', 'second'])
    await judgeCase({ sandbox, allowanceMs: 12_000 }, example, delivery)
    expect(sandbox.specs[0].timeoutMs).toBe(12_000)
  })

  it('releases the judge sandbox once when the suite abandons the case', async () => {
    const controller = new AbortController()
    const sandbox = new FakeSandbox(() => {
      controller.abort()
      return { exitCode: 1 }
    })
    await judgeCase({ sandbox, signal: controller.signal }, example, delivery)
    expect(sandbox.stopped).toBe(1)
  })

  it('leaves invalid delivery identifiers unverified without starting a sandbox', async () => {
    const sandbox = new FakeSandbox()
    expect(await judgeCase({ sandbox }, example, { ...delivery, sha: 'invalid' })).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('identifier'),
    })
    expect(sandbox.specs).toHaveLength(0)
  })

  it('leaves provider creation failures unverified with a diagnostic', async () => {
    const sandbox = new FakeSandbox()
    vi.spyOn(sandbox, 'create').mockRejectedValue(new Error('provider unavailable'))
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('provider unavailable'),
    })
  })

  it('runs no check if the trusted runner cannot be unpacked', async () => {
    const sandbox = reports(['first', 'second'])
    const execute = sandbox.backend.execute.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'execute').mockImplementation(async (cmd) => {
      const result = await execute(cmd)
      return cmd.includes('tar -xzf') ? { ...result, exitCode: 1 } : result
    })
    expect(await judgeCase({ sandbox }, example, delivery)).toEqual({
      status: 'unverified',
      reason: expect.stringContaining('trusted Vitest runner'),
    })
    expect(sandbox.backend.commands.some((cmd) => isRun(cmd))).toBe(false)
    expect(sandbox.stopped).toBe(1)
  })

  it('leaves upload failures unverified and stops the sandbox', async () => {
    const sandbox = new FakeSandbox()
    vi.spyOn(sandbox.backend, 'uploadFile').mockRejectedValue(new Error('upload unavailable'))
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('upload unavailable'),
    })
    expect(sandbox.stopped).toBe(1)
  })

  it('keeps reference evidence when the candidate checkout fails', async () => {
    const sandbox = reports(['first', 'second'])
    const execute = sandbox.backend.execute.bind(sandbox.backend)
    vi.spyOn(sandbox.backend, 'execute').mockImplementation(async (cmd) => {
      const result = await execute(cmd)
      return cmd.includes('git checkout') ? { ...result, exitCode: 1 } : result
    })
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('apply the delivery'),
      evidence: [{ command: 'npm test', referenceExitCode: 0 }],
    })
    expect(sandbox.stopped).toBe(1)
  })

  it.each([true, false])(
    'preserves a completed report when stop rejects (clean %s)',
    async (clean) => {
      const sandbox = clean
        ? reports(['first', 'second'])
        : reports(['first'], 1, false, ['second'])
      const create = sandbox.create.bind(sandbox)
      const stop = vi.fn().mockRejectedValue(new Error('cleanup unavailable'))
      vi.spyOn(sandbox, 'create').mockImplementation(async (spec) => ({
        ...(await create(spec)),
        stop,
      }))
      const verdict = await judgeCase({ sandbox }, example, delivery)
      if (clean) expect(verdict).toEqual(passed)
      else
        expect(verdict).toMatchObject({
          status: 'failed',
          failedTestIds: [testId('second')],
          missingTestIds: [],
          evidence: [{ command: 'npm test', referenceExitCode: 0, exitCode: 1 }],
        })
      expect(stop).toHaveBeenCalledOnce()
    },
  )

  it('stops and leaves preparation errors unverified', async () => {
    const sandbox = new FakeSandbox(() => ({ exitCode: 1 }))
    expect(await judgeCase({ sandbox }, example, delivery)).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('prepare'),
    })
    expect(sandbox.backend.commands).toHaveLength(1)
    expect(sandbox.stopped).toBe(1)
  })
})
