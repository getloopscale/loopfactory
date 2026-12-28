import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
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
/** Why a check cut by its limit was not judged; a held change with one is handed over (#1482). */
export const CHECK_TIMED_OUT = 'Command timed out'
type Evidence = { command: string; referenceExitCode: number; exitCode?: number }
export type Judgement = { evidence?: Evidence[]; reason: string; command?: string } & (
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
const { basename, extname } = require('node:path')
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

for (const entry of entries('-r', merge)) {
  const path = utf8.decode(entry.name)
  const name = basename(path)
  if (name !== 'package.json' && !/config/i.test(name)) continue
  if (!regular(entry.mode)) refuse(path)
  const text = git('cat-file', 'blob', entry.id).toString()
  for (const file of overlay) {
    if (text.includes(basename(file))) refuse(file)
  }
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

const reportSchema = z.object({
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

async function readReport(backend: SandboxBackend, path: string) {
  const bytes = await readBounded(backend, path, 'Vitest report', 8 << 20, 10_000)
  if (!bytes) return undefined
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const report = reportSchema.parse(JSON.parse(text))
    const occurrences = new Map<string, number>()
    const passed = new Map<string, number>()
    const failed = new Map<string, number>()
    let total = 0
    let passedCount = 0
    let failedCount = 0
    const files = new Set<string>()
    for (const file of report.testResults) {
      for (const test of file.assertionResults) {
        total++
        const id = JSON.stringify([file.name, ...test.ancestorTitles, test.title])
        occurrences.set(id, (occurrences.get(id) ?? 0) + 1)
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
      report.numFailedTests === 0 &&
      report.numFailedTestSuites === 0 &&
      report.testResults.every((file) => file.status === 'passed') &&
      passedCount > 0
    return { clean, total, occurrences, passed, files, failed }
  } catch {
    // An absent or malformed report has no usable test IDs.
  }
  return undefined
}

// Keep lifecycle hooks while disabling implicit installs in a trusted npx script.
const RUN_SCRIPT = String.raw`
const fs = require('node:fs')
const [name, script, manager, ...args] = process.argv.slice(1)
const original = fs.readFileSync('package.json')
const manifest = JSON.parse(original)
manifest.scripts[name] = script
try {
  fs.writeFileSync('package.json', JSON.stringify(manifest))
  const result = require('node:child_process').spawnSync(manager, args, { stdio: 'inherit' })
  process.exitCode = result.status ?? 1
} finally {
  fs.writeFileSync('package.json', original)
}
`

// A literal argument may contain Unicode and punctuation, but never an option,
// quoting, expansion, redirection or other shell syntax.
function literal(word: string) {
  return !/^[-#~]/.test(word) && !word.includes('\0') && !/['"\x60\\$;&|<>()*?{}[\]]/u.test(word)
}

type Runner = { command: string; filtered: boolean }

function directVitest(words: string[]): Runner | undefined {
  const run = words.indexOf('run')
  const prefix = words.slice(0, run).join(' ')
  if (run < 0 || !['vitest', 'npx vitest', 'pnpm vitest', 'pnpm exec vitest'].includes(prefix))
    return
  if (!words.slice(run + 1).every(literal)) return
  return {
    command: words.join(' ').replace(/^npx /, 'npx --no-install '),
    filtered: words.length > run + 1,
  }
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
  const runner = words.join(' ') + (manager === 'npm' ? ' --' : '')
  return {
    filtered: direct.filtered,
    command:
      direct.command === script
        ? runner
        : `node -e ${shellEscapePosix(RUN_SCRIPT)} -- ${shellEscapePosix(name)} ${shellEscapePosix(direct.command)} ${runner}`,
  }
}

const noVitest = {
  status: 'unverified',
  reason: 'Withheld tests were not run successfully by Vitest on the reference',
} as const

// Workers and reporter share an OS identity. Even a complete report is advisory only.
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
      const unpacked = await backend.execute(
        'mkdir -p /tmp/judge-modules/.bin && cd /tmp/judge-modules && tar -xzf /tmp/judge-vitest.tgz && ln -s ../vitest/vitest.mjs .bin/vitest',
        { timeoutMs: 60_000 },
      )
      if (unpacked.timedOut || unpacked.exitCode !== 0)
        return { status: 'unverified', reason: 'Could not prepare the trusted Vitest runner' }

      const filters = tests.map((path) => shellEscapePosix('./' + path)).join(' ')
      const references = new Map<number, NonNullable<Awaited<ReturnType<typeof readReport>>>>()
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
        const isolate = [
          'bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc',
          `--bind ${root} /tmp`,
          '--setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv XDG_CACHE_HOME /tmp/home/.cache',
          '--ro-bind /tmp/judge-modules /tmp/node_modules',
          '--unsetenv NODE_PATH',
          // The pinned Node image ships Yarn Classic under /opt. Corepack's shim
          // shadows it on PATH and only pnpm is prepared in the offline cache.
          '--setenv PATH "/tmp/node_modules/.bin:/opt/yarn-v1.22.22/bin:$PATH"',
          '--setenv YARN_OFFLINE true --setenv YARN_DISABLE_SELF_UPDATE_CHECK true',
          '--setenv COREPACK_HOME "$HOME/.cache/node/corepack" --setenv COREPACK_ENABLE_NETWORK 0',
          '--setenv npm_config_offline true',
          `--chdir ${dir} -- sh -c`,
        ].join(' ')
        for (const [i, { command }] of c.checks.entries()) {
          const runner = runners[i]
          const file = `${randomUUID()}.json`
          // Vitest unions positional filters. Only supply withheld paths to an
          // unfiltered command. The reference reports together must cover every path.
          const selection = runner.filtered ? '' : ' ' + filters
          const check = `${runner.command} --pool=forks --reporter=json --outputFile=/tmp/${file}${selection}`
          // The provider buffers both streams. Keep them inside the VM for both phases,
          // preserving the check's exit status and reading only the bounded report below.
          const { exitCode, timedOut } = await backend.execute(
            `${isolate} ${shellEscapePosix(check)} >/dev/null 2>&1`,
            {
              timeoutMs,
            },
          )
          if (phase === 'reference') evidence.push({ command, referenceExitCode: exitCode })
          else evidence[i].exitCode = exitCode
          if (timedOut) return { status: 'unverified', command, reason: CHECK_TIMED_OUT }

          const report = await readReport(backend, root + '/' + file)
          if (!report) {
            return { status: 'unverified', command, reason: `Invalid ${phase} Vitest report` }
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
      return {
        status: 'unverified',
        reason: "the report runs with the candidate's identity and cannot prove a pass",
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
