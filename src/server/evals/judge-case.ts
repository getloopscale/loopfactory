import { execFile } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readdirSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import { z } from 'zod'

import { dropGithubCredential, githubEgress } from '../factory/credential-renewal'
import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'

export type Delivery = { bundle: Buffer; sha: string }
type Evidence = { command: string; referenceExitCode: number; exitCode?: number }
export type Judgement = { evidence?: Evidence[]; reason: string; command?: string } & (
  /** Every withheld reference test passed, in reports only the trusted runner could write (#1755). */
  | { status: 'passed' }
  | { status: 'unmeasured' }
  | { status: 'unverified' }
  | {
      status: 'failed'
      exitCode?: number
      /** Reference occurrences that did not succeed, including the missing subset. */
      failedTestIds: string[]
      missingTestIds?: string[]
    }
)

// The evaluation process already runs the factory's locked Vitest. Package only its
// pnpm dependency tree, preserving the relative links and native binaries. No project
// files or package manager downloads participate in provisioning the runner.
async function packVitest() {
  const modules = resolve('node_modules')
  const store = join(modules, '.pnpm')
  const packages = new Set<string>()
  function visit(link: string) {
    const dir = relative(store, realpathSync(link)).split('/')[0]
    if (!dir || dir === '..') throw new Error('Vitest dependency outside the factory pnpm store')
    if (packages.has(dir)) return
    packages.add(dir)
    const deps = join(store, dir, 'node_modules')
    for (const entry of readdirSync(deps, { withFileTypes: true })) {
      const path = join(deps, entry.name)
      if (entry.isSymbolicLink()) visit(path)
      else if (entry.name.startsWith('@')) {
        for (const scoped of readdirSync(path, { withFileTypes: true }))
          if (scoped.isSymbolicLink()) visit(join(path, scoped.name))
      }
    }
  }
  visit(join(modules, 'vitest'))
  const { stdout } = await promisify(execFile)(
    'tar',
    ['-czf', '-', '--', 'vitest', ...Array.from(packages, (dir) => '.pnpm/' + dir)],
    { cwd: modules, encoding: 'buffer', maxBuffer: 64 << 20, timeout: 60_000 },
  )
  return stdout
}

let runnerArchive: Promise<Buffer> | undefined

const SOURCE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.rb',
  '.php',
  '.cs',
  '.swift',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.css',
  '.scss',
  '.html',
  '.vue',
  '.svelte',
  '.sql',
]

/**
 * Run entirely inside the fresh sandbox. Keep Git's NUL-delimited paths and binary blobs there,
 * outside the backend's text output limits. Only the trusted commits decide which paths to read.
 */
const PREPARE = String.raw`
const { execFileSync } = require('node:child_process')
const { basename, extname, posix } = require('node:path')
const [url, base, merge, delivered, integration] = process.argv.slice(2)
const extensions = new Set(${JSON.stringify(SOURCE_EXTENSIONS)})
const testFile = ${TEST_FILE}
function git(...args) {
  return execFileSync('git', args, { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
}
// Git paths are bytes. Preserve a leading BOM as part of a trusted path and never
// decode a delivered filename just to find out whether it matches.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
function* records(...args) {
  const data = git(...args)
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0, start)
    if (end < 0) throw Error('Incomplete Git listing')
    yield data.subarray(start, end)
    start = end + 1
  }
}
function* entries(...args) {
  for (const row of records('ls-tree', '-z', ...args)) {
    const tab = row.indexOf(9)
    if (tab < 0) throw Error('Invalid Git tree entry')
    const [mode, type, id] = row.toString('ascii', 0, tab).split(' ')
    yield { mode, type, id, name: row.subarray(tab + 1) }
  }
}
function refuse(path) {
  console.log(JSON.stringify({ reason: 'Cannot safely overlay ' + path }))
  process.exit(0)
}

git('init', '-q')
git('remote', 'add', 'origin', url)
git('fetch', '--no-tags', 'origin', base, merge)
git('update-ref', 'refs/remotes/origin/' + integration, base)
git('read-tree', base)
const tests = []
const overlay = []
for (const raw of records('diff', '--name-only', '-z', '--no-renames', base, merge, '--')) {
  const path = utf8.decode(raw)
  const name = basename(path)
  if (testFile.test(name)) {
    tests.push(path)
    continue
  }
  if (!extensions.has(extname(name)) || testFile.test(path) || /config|setup/i.test(name)) refuse(path)
  overlay.push(path)
}

function regular(mode) {
  return mode === '100644' || mode === '100755'
}

// Files that decide how Vitest runs, whoever delivers them (#1755).
function runsVitest(name) {
  return name === 'package.json' || name === 'pnpm-workspace.yaml' || /^vite(st)?\.(config|workspace)(\.|$)/.test(name)
}
// The value after a key, up to the comma or brace that closes it.
function valueAt(text, start) {
  let depth = 0
  let end = start
  for (; end < text.length; end++) {
    const c = text[end]
    if ('[{('.includes(c)) depth++
    else if (']})'.includes(c)) {
      if (!depth) break
      if (!--depth) { end++; break }
    } else if ((c === ',' || c === '\n') && !depth) break
  }
  return text.slice(start, end)
}
// Paths the trusted Vitest configs and manifests name as setupFiles, globalSetup or a reporter.
const named = new Set()
function nameFile(dir, value) {
  if (!value.includes('/') && !/\.[cm]?[jt]sx?$/.test(value)) return
  const path = posix.normalize(posix.join(dir, value))
  if (!path.startsWith('../')) named.add(path)
}
for (const entry of entries('-r', merge)) {
  const path = utf8.decode(entry.name)
  const name = basename(path)
  if (name !== 'package.json' && !/config/i.test(name)) continue
  if (!regular(entry.mode)) refuse(path)
  const text = git('cat-file', 'blob', entry.id).toString()
  for (const file of overlay) {
    if (text.includes(basename(file))) refuse(file)
  }
  if (!runsVitest(name)) continue
  const dir = posix.dirname(path)
  for (const key of text.matchAll(/\b(?:setupFiles|globalSetup|reporters?)\b['"]?\s*:/g))
    for (const literal of valueAt(text, key.index + key[0].length).matchAll(/(['"\x60])([^'"\x60]+)\1/g))
      nameFile(dir, literal[2])
  for (const option of text.matchAll(/--(?:setupFiles|globalSetup|reporter)[= ]+([^\s"'\x60]+)/g))
    nameFile(dir, option[1])
}

// Resolve one component at a time without pathspecs. Never descend into a directory
// at the requested leaf, follow a link, or materialize any other delivered files.
function fileAt(commit, path) {
  let tree = commit
  const parts = path.split('/')
  for (const [i, part] of parts.entries()) {
    const wanted = Buffer.from(part)
    const entry = Array.from(entries(tree)).find(item => item.name.equals(wanted))
    if (!entry) return
    const { mode, type, id } = entry
    if (i < parts.length - 1) {
      if (type !== 'tree') return
      tree = id
    } else {
      if (type === 'tree') return
      if (!regular(mode)) throw Error('Unsupported file: ' + path)
      return { mode, id }
    }
  }
}

const heads = git('bundle', 'unbundle', '../../delivery.bundle').toString().split('\n')
if (!heads.some(line => line.startsWith(delivered + ' ')) ||
    git('cat-file', '-t', delivered).toString().trim() !== 'commit') throw Error('Missing delivered commit')
// Delivered files outside the overlay never reach the checkout. A delivery that tries to change how
// Vitest runs is still named and left unverified (#1755). Every other delivered file goes through.
for (const raw of records('diff', '--name-only', '-z', '--no-renames', base, delivered, '--')) {
  const path = raw.toString('utf8')
  if (runsVitest(basename(path)) || named.has(path) || named.has(path.replace(/\.[^./]+$/, ''))) {
    console.log(JSON.stringify({ reason: 'The delivery changes how Vitest runs: ' + path }))
    process.exit(0)
  }
}
// A file may replace a directory or vice versa, even across the test/source boundary.
// Remove only absent paths first. Git must still reject conflicts with retained entries.
const changes = [
  ...tests.map(path => ({ path, file: fileAt(merge, path) })),
  ...overlay.map(path => ({ path, file: fileAt(delivered, path) })),
]
for (const { path, file } of changes) {
  if (!file) git('update-index', '--force-remove', '--', path)
}
for (const { path, file } of changes) {
  if (file) git('update-index', '--add', '--cacheinfo', file.mode, file.id, path)
}
// Checks compare committed trees. Keep the base as both the integration tip and sole parent.
const tree = git('write-tree').toString().trim()
const head = git('-c', 'user.name=Judge', '-c', 'user.email=judge@example.invalid',
  'commit-tree', tree, '-p', base, '-m', 'Judged changes').toString().trim()
// Save only Git metadata before any reference command can generate files.
require('node:fs').cpSync('.git', '../../judge-candidate/judge-work/.git', { recursive: true })
git('checkout', '--force', '--detach', merge)
const manifest = fileAt(merge, 'package.json')
const scripts = manifest ? JSON.parse(git('cat-file', 'blob', manifest.id)).scripts : {}
console.log(JSON.stringify({ head, tests: tests.filter(path => fileAt(merge, path)), scripts }))
`

/** Where the trusted runner lives inside the jail, read-only, and where only its main process writes reports. */
const MODULES = '/tmp/node_modules'
const REPORTS = MODULES + '/.report'

/**
 * The trusted reporter, loaded by Vitest's main process before any worker exists (#1755). It starts every
 * worker through `judge-worker`, and on init, before the pool starts, takes the host's nonce from beside the
 * report and deletes it. The report goes where no worker can reach, with the nonce, so the host can tell it
 * from one anything else wrote.
 */
const REPORTER = String.raw`
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { JsonReporter } from 'vitest/node'
// Vitest's forks pool calls fork() without an execPath.
process.execPath = '${MODULES}/.bin/judge-worker'
function outputOf(config) {
  const output = config.outputFile
  return typeof output === 'string' ? output : output?.json
}
export default class JudgeReporter extends JsonReporter {
  nonce = ''
  constructor() { super({}) }
  onInit(ctx) {
    super.onInit(ctx)
    const target = outputOf(ctx.config)
    if (!target) return
    try { this.nonce = readFileSync(target + '.nonce', 'utf8') } catch {}
    rmSync(target + '.nonce', { force: true })
  }
  // The JSON report leaves out unhandled errors, such as a worker's intercepted process.exit.
  async onTestRunEnd(modules, errors = []) {
    const target = outputOf(this.ctx.config)
    if (!target) return
    const partial = target + '.partial'
    this.options = { outputFile: partial }
    await super.onTestRunEnd(modules, errors)
    const report = JSON.parse(readFileSync(partial, 'utf8'))
    rmSync(partial)
    writeFileSync(target, JSON.stringify({ ...report, unhandledErrors: errors.length, nonce: this.nonce }))
  }
}
`

/**
 * Each Vitest worker runs in a jail of its own: a new PID namespace and /proc, so it cannot see the main
 * process, its environment, descriptors or memory, and a tmpfs over the report directory.
 */
const WORKER = `#!/bin/sh
exec bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc --tmpfs ${REPORTS} -- node "$@"
`

/** What the tripwire's failure says, so the host can tell it from a reference test's own failure. */
const TRIPPED = 'judge tripwire: an assertion that must fail passed'

/**
 * The judge's tripwire, a setup file of the factory's config, run by each worker before the test file and so
 * before any delivered code (#1755). The withheld tests import the delivery, which then runs in their realm and
 * could make every assertion a no-op. After each test, under that test's own name and state, assertions that
 * must fail are made on values fresh for that test; one that passes fails the test with `TRIPPED`, and the host
 * answers `unverified`. A delivery cannot tell these from the test's own assertions by the test's name, but it can
 * by the values it returned itself or the stack; the pull request states what is left.
 */
const TRIPWIRE = String.raw`
import { randomBytes, randomInt } from 'node:crypto'
import * as strict from 'node:assert/strict'
import { afterEach, assert, expect } from 'vitest'
afterEach(() => {
  const text = randomBytes(8 + randomInt(8)).toString('hex')
  const other = text + randomBytes(1 + randomInt(4)).toString('hex')
  const number = randomInt(1, 1 << 30)
  const key = 'k' + randomBytes(3).toString('hex')
  const probes = [
    () => expect(number).toBe(number + 1),
    () => expect(text).not.toBe(text),
    () => expect({ [key]: text }).toEqual({ [key]: other }),
    () => expect([number]).toStrictEqual([number, number]),
    () => expect(text).toContain(other),
    () => expect(number).toBeGreaterThan(number + 1),
    () => expect(number - number).toBeTruthy(),
    () => expect(() => text).toThrow(),
    () => assert.equal(text, other),
    () => strict.equal(number, number + 1),
  ]
  for (const [i, probe] of probes.entries()) {
    let threw = false
    try { probe() } catch { threw = true }
    if (!threw) throw new Error('${TRIPPED} (probe ' + i + ')')
  }
})
`

const reportSchema = z.object({
  nonce: z.string().optional(),
  unhandledErrors: z.number().int().nonnegative(),
  success: z.boolean(),
  numFailedTests: z.number().int().nonnegative(),
  numFailedTestSuites: z.number().int().nonnegative(),
  numTotalTests: z.number().int().nonnegative(),
  numPassedTests: z.number().int().nonnegative(),
  testResults: z.array(
    z.object({
      name: z.string(),
      status: z.enum(['passed', 'failed']),
      assertionResults: z.array(
        z.object({
          ancestorTitles: z.array(z.string()),
          title: z.string(),
          status: z.enum(['passed', 'failed', 'pending', 'skipped', 'todo']),
          failureMessages: z.array(z.string()).nullish(),
        }),
      ),
    }),
  ),
})

export class TransferTooLarge extends Error {
  constructor(file: string, limit: number, minimum: number) {
    super(`${file} is at least ${minimum} bytes, exceeding the ${limit} byte limit`)
  }
}

// downloadFile buffers the whole file. Bound each read at the source, including
// one probe byte for growth. Base64 survives text backends and the final marker
// detects truncated stdout even when the remaining bytes are valid JSON.
export async function readBounded(
  backend: SandboxBackend,
  path: string,
  file: string,
  limit: number,
  timeoutMs: number,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let offset = 0
  for (;;) {
    const count = Math.min(8 << 20, limit - offset + 1)
    const read = `dd if=${shellEscapePosix(path)} bs=64K iflag=skip_bytes,count_bytes skip=${offset} count=${count} status=none | base64 -w0`
    const result = await backend.execute(
      `bash -o pipefail -c ${shellEscapePosix(read)} && printf .`,
      { timeoutMs },
    )
    if (result.timedOut || result.exitCode !== 0) throw new Error(`Could not read ${file}`)
    if (result.stdout.length > 4 * Math.ceil(count / 3) + 1) return undefined
    const chunk = Buffer.from(result.stdout.slice(0, -1), 'base64')
    if (chunk.toString('base64') + '.' !== result.stdout) return undefined
    offset += chunk.length
    if (offset > limit) throw new TransferTooLarge(file, limit, offset)
    chunks.push(chunk)
    if (chunk.length < count) return Buffer.concat(chunks, offset)
  }
}

function sameNonce(reported: string | undefined, nonce: string) {
  const [a, b] = [Buffer.from(reported ?? ''), Buffer.from(nonce)]
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readReport(backend: SandboxBackend, path: string, nonce: string) {
  const bytes = await readBounded(backend, path, 'Vitest report', 8 << 20, 10_000)
  if (!bytes) return undefined
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const report = reportSchema.parse(JSON.parse(text))
    if (!sameNonce(report.nonce, nonce)) return 'no nonce' as const
    const occurrences = new Map<string, number>()
    const passed = new Map<string, number>()
    const failed = new Map<string, number>()
    let total = 0
    let passedCount = 0
    let failedCount = 0
    const files = new Set<string>()
    const tripped: string[] = []
    for (const file of report.testResults) {
      for (const test of file.assertionResults) {
        total++
        const id = JSON.stringify([file.name, ...test.ancestorTitles, test.title])
        occurrences.set(id, (occurrences.get(id) ?? 0) + 1)
        if (test.failureMessages?.some((message) => message.includes(TRIPPED))) tripped.push(id)
        if (test.status === 'failed') {
          failedCount++
          failed.set(id, (failed.get(id) ?? 0) + 1)
        }
        if (test.status !== 'passed') continue
        files.add(file.name)
        passedCount++
        // Keep multiplicity even when two tests share a title.
        passed.set(id, (passed.get(id) ?? 0) + 1)
      }
    }
    if (
      total !== report.numTotalTests ||
      passedCount !== report.numPassedTests ||
      failedCount !== report.numFailedTests
    )
      return undefined
    const clean =
      report.success &&
      report.unhandledErrors === 0 &&
      report.numFailedTests === 0 &&
      report.numFailedTestSuites === 0 &&
      report.testResults.every((file) => file.status === 'passed') &&
      passedCount > 0
    return { clean, total, occurrences, passed, files, failed, tripped }
  } catch {
    // An absent or malformed report has no usable test IDs.
  }
  return undefined
}

/**
 * The factory's own Vitest config (#1755), loaded natively from the read-only runner. Vitest's main process holds
 * the nonce and writes the report, so it never loads the project's config, its plugins, `globalSetup` or the
 * PostCSS config Vite would otherwise look up: anything there may import delivered code, or be planted in the
 * checkout by it. Its one setup file is the judge's tripwire, which every worker runs before the test file.
 */
const CONFIG = `export default { css: { postcss: {} }, test: { setupFiles: ['${MODULES}/judge-tripwire.mjs'] } }\n`

// A literal argument may contain Unicode and punctuation, but never an option,
// quoting, expansion, redirection or other shell syntax.
function literal(word: string) {
  return !/^[-#~]/.test(word) && !word.includes('\0') && !/['"\x60\\$;&|<>()*?{}[\]]/u.test(word)
}

/** What a check runs: Vitest's arguments, and the lifecycle scripts the package manager would run around it. */
type Runner = { args: string; filtered: boolean; pre?: string; post?: string }

function directVitest(words: string[]): Runner | undefined {
  const run = words.indexOf('run')
  const prefix = words.slice(0, run).join(' ')
  if (run < 0 || !['vitest', 'npx vitest', 'pnpm vitest', 'pnpm exec vitest'].includes(prefix))
    return
  if (!words.slice(run + 1).every(literal)) return
  return { args: words.slice(run).join(' '), filtered: words.length > run + 1 }
}

function vitestCommand(command: string, scripts?: Record<string, string>) {
  const words = command.trim().split(/\s+/)
  const [manager, verb, scriptName] = words
  if (!['npm', 'pnpm', 'yarn'].includes(manager) || (verb !== 'test' && verb !== 'run'))
    return directVitest(words)
  if (words.length !== (verb === 'test' ? 2 : 3)) return
  const name = scriptName ?? 'test'
  if (!literal(name) || !scripts || !Object.hasOwn(scripts, name)) return
  const script = scripts[name]
  if (typeof script !== 'string') return
  const direct = directVitest(script.trim().split(/\s+/))
  if (!direct) return
  // The package manager would run these around the script. They run apart from Vitest, in a jail of their own.
  const hook = (stage: string) =>
    Object.hasOwn(scripts, stage + name) && typeof scripts[stage + name] === 'string'
      ? `${manager} run ${stage}${name}`
      : undefined
  return { ...direct, pre: hook('pre'), post: hook('post') }
}

const noVitest = {
  status: 'unverified',
  reason: 'Withheld tests were not run successfully by Vitest on the reference',
} as const

// Workers and reporter share an OS identity. A report counts only when no delivered code could have written
// it: it sits outside the reach of the jailed workers and lifecycle scripts, and carries the nonce only
// Vitest's main process holds, which loads nothing but the factory's runner and config.
type JudgeDeps = {
  /** Dedicated read-only access during reference preparation for held trials. */
  evaluationReadToken?: string
  sandbox: IsolatedSandboxProvider
  checkMs?: number
  signal?: AbortSignal
  allowanceMs?: number
}

export async function judgeCase(
  deps: JudgeDeps,
  c: EvalCase,
  delivery: Delivery,
): Promise<Judgement> {
  const evidence: Evidence[] = []
  const verdict = await measureCase(deps, c, delivery, evidence)
  return evidence.length ? { ...verdict, evidence } : verdict
}

async function measureCase(
  deps: JudgeDeps,
  c: EvalCase,
  delivery: Delivery,
  evidence: Evidence[],
): Promise<Judgement> {
  const merge = c.original.mergedSha
  if (/^0{40}$/.test(merge))
    return { status: 'unverified', reason: 'No reference merge for this case' }
  if (!c.checks.length) return { status: 'unverified', reason: 'No recorded check commands' }
  if (
    ![c.baseSha, merge, delivery.sha].every((sha) => /^[a-f0-9]{40}$/.test(sha)) ||
    !/^[\w.-]+\/[\w.-]+$/.test(c.repository)
  ) {
    return { status: 'unverified', reason: 'Invalid repository or commit identifier' }
  }

  const timeoutMs = deps.checkMs ?? DEFAULT_CHECK_MS
  const dir = '/tmp/judge-work'
  const referenceRoot = '/tmp/judge-reference'
  const candidateRoot = '/tmp/judge-candidate'
  try {
    const egress = [
      deps.evaluationReadToken ? githubEgress(deps.evaluationReadToken) : { domain: 'github.com' },
      ...['registry.npmjs.org', ...c.egress].map((domain) => ({ domain })),
    ]
    const sandbox = await createIsolatedSandbox(
      deps.sandbox,
      {
        owner: { owner: 'eval', caseId: c.id, runId: randomUUID() },
        egress,
        timeoutMs: Math.min(
          deps.sandbox.maxSessionMs ?? Infinity,
          deps.allowanceMs ?? Infinity,
          360_000 + 2 * timeoutMs * c.checks.length,
        ),
      },
      { signal: deps.signal },
    )
    let stopping: Promise<void> | undefined
    // Abort and normal cleanup share one attempt. Cleanup cannot replace a completed verdict.
    const stop = () =>
      (stopping ??= Promise.resolve()
        .then(() => sandbox.stop())
        .catch(() => console.warn('evals: could not stop the case judge sandbox', sandbox.id)))
    const abort = () => void stop()
    deps.signal?.addEventListener('abort', abort, { once: true })
    try {
      deps.signal?.throwIfAborted()
      const { backend } = sandbox
      await backend.uploadFile('/tmp/prepare.cjs', PREPARE)
      await backend.uploadFile('/tmp/delivery.bundle', delivery.bundle)
      const prepared = await backend.execute(
        `mkdir -p ${referenceRoot}/judge-work ${referenceRoot}/home ${candidateRoot}/home && cd ${referenceRoot}/judge-work && node ../../prepare.cjs https://github.com/${c.repository}.git ${c.baseSha} ${merge} ${delivery.sha} ${shellEscapePosix(c.integrationBranch)} 2>/dev/null`,
        { timeoutMs: 180_000 },
      )
      if (deps.evaluationReadToken) await dropGithubCredential(sandbox, egress)
      if (prepared.timedOut || prepared.exitCode !== 0) {
        return {
          status: 'unverified',
          reason: 'Could not prepare the reference checkout and delivery',
        }
      }
      const result = JSON.parse(prepared.stdout)
      if (result.reason) return { status: 'unverified', reason: result.reason }
      if (!/^[a-f0-9]{40}$/.test(result.head)) throw new Error('Incomplete judge checkout')
      const tests: string[] = result.tests
      const runners: Runner[] = []
      for (const { command } of c.checks) {
        const runner = vitestCommand(command, result.scripts)
        if (!runner)
          return { status: 'unmeasured', command, reason: `Unsupported Vitest command: ${command}` }
        runners.push(runner)
      }
      if (!tests.length) return noVitest

      const archive = await (runnerArchive ??= packVitest().catch((error) => {
        runnerArchive = undefined
        throw error
      }))
      await backend.uploadFile('/tmp/judge-vitest.tgz', archive)
      await backend.uploadFile('/tmp/judge-reporter.mjs', REPORTER)
      await backend.uploadFile('/tmp/judge-tripwire.mjs', TRIPWIRE)
      await backend.uploadFile('/tmp/judge-worker', WORKER)
      await backend.uploadFile('/tmp/judge.config.mjs', CONFIG)
      const unpacked = await backend.execute(
        [
          `mkdir -p /tmp/judge-modules/.bin /tmp/judge-modules/.report ${referenceRoot}-report ${candidateRoot}-report`,
          'cd /tmp/judge-modules',
          'tar -xzf /tmp/judge-vitest.tgz',
          'ln -s ../vitest/vitest.mjs .bin/vitest',
          'cp /tmp/judge-reporter.mjs judge-reporter.mjs',
          'cp /tmp/judge-tripwire.mjs judge-tripwire.mjs',
          'cp /tmp/judge.config.mjs judge.config.mjs',
          'cp /tmp/judge-worker .bin/judge-worker',
          'chmod 755 .bin/judge-worker',
        ].join(' && '),
        { timeoutMs: 60_000 },
      )
      if (unpacked.timedOut || unpacked.exitCode !== 0)
        return { status: 'unverified', reason: 'Could not prepare the trusted Vitest runner' }

      const filters = tests.map((path) => shellEscapePosix('./' + path)).join(' ')
      type Report = Exclude<Awaited<ReturnType<typeof readReport>>, 'no nonce' | undefined>
      const references = new Map<number, Report>()
      const remaining = new Set(tests.map((path) => dir + '/' + path))
      for (const phase of ['reference', 'candidate'] as const) {
        const root = phase === 'reference' ? referenceRoot : candidateRoot
        if (phase === 'candidate') {
          const checkout = await backend.execute(
            `cd ${root}/judge-work && git checkout --force --detach ${result.head} >/dev/null 2>&1`,
            { timeoutMs: 180_000 },
          )
          if (checkout.timedOut || checkout.exitCode !== 0)
            return { status: 'unverified', reason: 'Could not apply the delivery' }
        }
        // Give both runs the same absolute test IDs but disjoint writable storage, even
        // for builds outside the checkout. Each command sees its own phase's prior output.
        // Only Vitest's main process sees the report directory. Lifecycle scripts, like the workers, see a tmpfs.
        const isolate = (reports: string) => [
          'bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc',
          `--bind ${root} /tmp`,
          '--setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv XDG_CACHE_HOME /tmp/home/.cache',
          `--ro-bind /tmp/judge-modules ${MODULES}`,
          // Outside the phase's writable root.
          reports,
          '--unsetenv NODE_PATH',
          // The pinned Node image ships Yarn Classic under /opt. Corepack's shim
          // shadows it on PATH and only pnpm is prepared in the offline cache.
          '--setenv PATH "/tmp/node_modules/.bin:/opt/yarn-v1.22.22/bin:$PATH"',
          '--setenv YARN_OFFLINE true --setenv YARN_DISABLE_SELF_UPDATE_CHECK true',
          '--setenv COREPACK_HOME "$HOME/.cache/node/corepack" --setenv COREPACK_ENABLE_NETWORK 0',
          '--setenv npm_config_offline true',
          `--chdir ${dir} -- sh -c`,
        ].join(' ')
        const trusted = isolate(`--bind ${root}-report ${REPORTS}`)
        const jailed = isolate(`--tmpfs ${REPORTS}`)
        for (const [i, { command }] of c.checks.entries()) {
          const runner = runners[i]
          const file = `${randomUUID()}.json`
          // Vitest unions positional filters. Only supply withheld paths to an
          // unfiltered command. The reference reports together must cover every path.
          const selection = runner.filtered ? '' : ' ' + filters
          // The factory's runner and config, never a package manager: nothing in this process is the project's.
          const check = `${MODULES}/.bin/vitest ${runner.args} --config=${MODULES}/judge.config.mjs --configLoader=native --root=${dir} --pool=forks --reporter=${MODULES}/judge-reporter.mjs --outputFile=${REPORTS}/${file}${selection}`
          // Each step stops the chain on failure, as the package manager stops at a failing script.
          const steps = [
            ...(runner.pre ? [`${jailed} ${shellEscapePosix(runner.pre)}`] : []),
            `${trusted} ${shellEscapePosix(check)}`,
            ...(runner.post ? [`${jailed} ${shellEscapePosix(runner.post)}`] : []),
          ]
          // Fresh for each run, never in the checkout, the environment or an argument: only beside the
          // report, where no worker or lifecycle script can look, until the trusted reporter takes it before any
          // worker starts.
          const nonce = randomBytes(32).toString('hex')
          await backend.uploadFile(`${root}-report/${file}.nonce`, nonce)
          // The provider buffers both streams. Keep them inside the VM for both phases,
          // preserving the check's exit status and reading only the bounded report below.
          const { exitCode, timedOut } = await backend.execute(
            steps.map((step) => `${step} >/dev/null 2>&1`).join(' && '),
            {
              timeoutMs,
            },
          )
          if (phase === 'reference') evidence.push({ command, referenceExitCode: exitCode })
          else evidence[i].exitCode = exitCode
          if (timedOut) return { status: 'unverified', command, reason: 'Command timed out' }

          const report = await readReport(backend, `${root}-report/${file}`, nonce)
          if (!report) {
            return { status: 'unverified', command, reason: `Invalid ${phase} Vitest report` }
          }
          if (report === 'no nonce') {
            return {
              status: 'unverified',
              command,
              reason: `The ${phase} Vitest report does not carry the run's nonce`,
            }
          }
          // Assertions that must fail passed: whatever else the report says, it cannot prove a pass.
          if (report.tripped.length) {
            return {
              status: 'unverified',
              command,
              reason: `Vitest's assertions did not fail where they must in the ${phase} run: ${report.tripped[0]}`,
            }
          }
          if (phase === 'reference') {
            if (!report.clean) return noVitest
            for (const file of report.files) remaining.delete(file)
            references.set(i, report)
            continue
          }
          const reference = references.get(i)
          if (!reference) return noVitest
          const failedTestIds: string[] = []
          const missingTestIds: string[] = []
          // Match occurrences by reference ID. Candidate-only names never reach the receipt.
          for (const [id, count] of reference.occurrences) {
            const deficit = (reference.passed.get(id) ?? 0) - (report.passed.get(id) ?? 0)
            const reportedFailures = Math.min(count, report.failed.get(id) ?? 0)
            const affected = Math.max(deficit, reportedFailures)
            for (let n = 0; n < affected; n++) {
              failedTestIds.push(id)
              if (n >= reportedFailures) missingTestIds.push(id)
            }
          }
          if (!report.clean || report.total !== reference.total || failedTestIds.length) {
            return {
              status: 'failed',
              command,
              exitCode,
              failedTestIds,
              missingTestIds,
              reason: 'Vitest did not reproduce the passing reference tests and totals',
            }
          }
        }
        if (remaining.size) return noVitest
      }
      // A run whose exit differs from the reference's is no pass, even with every test reported passing.
      const exit = evidence.find((e) => e.exitCode !== e.referenceExitCode)
      if (exit) {
        return {
          status: 'unverified',
          command: exit.command,
          reason: `The candidate exited with ${exit.exitCode} where the reference exited with ${exit.referenceExitCode}`,
        }
      }
      return {
        status: 'passed',
        reason: 'Every withheld reference test passed in reports only the trusted runner wrote',
      }
    } finally {
      deps.signal?.removeEventListener('abort', abort)
      await stop()
    }
  } catch (error) {
    if (error instanceof TransferTooLarge) return { status: 'unmeasured', reason: error.message }
    return {
      status: 'unverified',
      reason: deps.evaluationReadToken ? 'Could not complete the case judge' : String(error),
    }
  }
}
