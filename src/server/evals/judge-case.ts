import { execFile } from 'node:child_process'
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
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
// The first path the overlay cannot take, and why. Named once the delivery is known, with whether it changed it too.
let refused
function refuse(path, why) {
  refused ??= { path, why }
}
// Documents run nowhere: the judged tree keeps the base copy, and the withheld tests alone decide (#1949).
function document(name) {
  return /\.(md|mdx|markdown|txt|rst|adoc)$/i.test(name) ||
    /^(README|CHANGELOG|LICEN[CS]E|NOTICE|AUTHORS|CONTRIBUTING|COPYING)$/i.test(name)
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
  if (document(name)) continue
  if (testFile.test(path)) refuse(path, 'a test file')
  else if (runsVitest(name)) refuse(path, 'a file that decides how Vitest runs')
  // pnpm loads it on install, and an install step reaches the network.
  else if (/^\.pnpmfile\./i.test(name)) refuse(path, 'a file the package manager loads')
  else if (!extensions.has(extname(name))) refuse(path, 'not a source file')
  else if (/config|setup/i.test(name)) refuse(path, 'a configuration or setup file')
  else overlay.push(path)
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
  if (!regular(entry.mode)) {
    refuse(path, 'a configuration file that is not a regular file')
    continue
  }
  // Anything a manifest or configuration names, in any script or setting, never comes from the delivery.
  const text = git('cat-file', 'blob', entry.id).toString()
  for (const file of overlay) {
    if (text.includes(basename(file))) refuse(file, 'named by ' + path)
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
if (refused) {
  const wanted = Buffer.from(refused.path)
  let changed = false
  for (const raw of records('diff', '--name-only', '-z', '--no-renames', base, delivered, '--'))
    if (raw.equals(wanted)) changed = true
  const delivery = changed ? 'the delivery changed it too' : 'the delivery left it alone'
  console.log(JSON.stringify({ reason: 'Cannot safely overlay ' + refused.path + ': ' + refused.why + '; ' + delivery }))
  process.exit(0)
}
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

/** Where every jail sees its phase's checkout, and so how test IDs name files whichever phase ran them. */
const WORK = '/tmp/judge-work'
/** The trusted runner, read-only in every jail, and where only its main process writes reports: a tmpfs in each jail. */
const MODULES = '/tmp/node_modules'
const REPORTS = MODULES + '/.report'
/**
 * The main process's temporary directory, where it leaves the transformed modules its workers load, and where each
 * command's stderr goes: read-only in every jail.
 */
const MAIN = '/tmp/judge-main'

/** Where the main process finds the run's tripwire names, set by the run's config in that process only. */
const TRIPWIRES = 'loopfactory.judge.tripwires'

/**
 * The trusted reporter, loaded by Vitest's main process before any worker exists (#1755). It starts every
 * worker through `judge-worker`, and on init, before the pool starts, takes the host's nonce from beside the
 * report and deletes it. The report goes where no worker can reach, with the nonce, so the host can tell it
 * from one anything else wrote.
 *
 * As each withheld file ends, it takes the run's tripwire tests out of the file before anything counts them: each
 * must be there and must have failed, or the report names it as tripped. The file then passes or fails by its own
 * tests and errors alone, so the report's totals and the exit code are those of the withheld tests.
 */
const REPORTER = String.raw`
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JsonReporter } from 'vitest/node'
// Vitest's forks pool calls fork() without an execPath.
process.execPath = fileURLToPath(new URL('.bin/judge-worker', import.meta.url))
function outputOf(config) {
  const output = config.outputFile
  return typeof output === 'string' ? output : output?.json
}
const failed = (task) => task.result?.state === 'fail' || (task.tasks ?? []).some(failed)
export default class JudgeReporter extends JsonReporter {
  nonce = ''
  tripped = []
  constructor() { super({}) }
  onInit(ctx) {
    super.onInit(ctx)
    const target = outputOf(ctx.config)
    if (!target) return
    try { this.nonce = readFileSync(target + '.nonce', 'utf8') } catch {}
    rmSync(target + '.nonce', { force: true })
  }
  onTestModuleEnd(module) {
    super.onTestModuleEnd?.(module)
    const names = globalThis[Symbol.for('${TRIPWIRES}')]?.[module.moduleId]
    const path = relative(this.ctx.config.root, module.moduleId)
    const file = module.task
    // A file that never collected has no tests of its own either; the comparison names them.
    if (!names || (!file.tasks.length && file.result?.state === 'fail')) return
    const seen = new Set()
    file.tasks = file.tasks.filter((task) => {
      if (!names.includes(task.name)) return true
      if (task.type !== 'test' || seen.has(task.name) || task.result?.state !== 'fail')
        this.tripped.push(JSON.stringify([path, task.name]))
      seen.add(task.name)
      return false
    })
    for (const name of names) if (!seen.has(name)) this.tripped.push(JSON.stringify([path, name]))
    if (file.result?.state === 'fail' && !file.result.errors?.length && !file.tasks.some(failed))
      file.result.state = 'pass'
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
    // Relative to the root, so the host names each file as it does whatever directory it ran in.
    for (const file of report.testResults ?? []) file.name = relative(this.ctx.config.root, file.name)
    writeFileSync(
      target,
      JSON.stringify({ ...report, unhandledErrors: errors.length, tripped: this.tripped, nonce: this.nonce }),
    )
  }
}
`

/**
 * The jail of each Vitest worker and lifecycle script, for the phase whose writable root is `root`: a new PID namespace
 * and /proc, so it cannot see the main process, its environment, descriptors or memory; a read-only view of everything
 * but that root, mounted at /tmp and at its own path, where the main process names the files it gives the workers; and
 * a tmpfs over the report directory, which also holds the run's config and so its tripwire names and values. The
 * modules the main process transforms for it are read-only.
 *
 * It is the only namespace layer (#1755). The main process that starts the workers runs outside any jail: Ubuntu's
 * AppArmor profile for Bubblewrap denies capabilities to everything a Bubblewrap starts, so a jail nested in another
 * cannot set itself up there.
 */
function jail(root: string, online = false) {
  return [
    'bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc',
    `--bind ${root} /tmp`,
    `--bind ${root} ${root}`,
    '--setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv XDG_CACHE_HOME /tmp/home/.cache',
    `--ro-bind ${MODULES} ${MODULES}`,
    `--tmpfs ${REPORTS}`,
    `--ro-bind ${MAIN} ${MAIN}`,
    '--unsetenv NODE_PATH --unsetenv JUDGE_ROOT',
    // The pinned Node image ships Yarn Classic under /opt. Corepack's shim
    // shadows it on PATH and only pnpm is prepared in the offline cache.
    `--setenv PATH "${MODULES}/.bin:/opt/yarn-v1.22.22/bin:$PATH"`,
    // Only an install step reaches the registry; every other step runs offline.
    online
      ? '--unsetenv YARN_OFFLINE --unsetenv npm_config_offline --setenv YARN_DISABLE_SELF_UPDATE_CHECK true'
      : '--setenv YARN_OFFLINE true --setenv YARN_DISABLE_SELF_UPDATE_CHECK true',
    '--setenv COREPACK_HOME "$HOME/.cache/node/corepack" --setenv COREPACK_ENABLE_NETWORK 0',
    ...(online ? [] : ['--setenv npm_config_offline true']),
    `--chdir ${WORK}`,
  ].join(' ')
}

/** Started by Vitest's main process for each worker, with the phase root the host gave that process. */
const WORKER = `#!/bin/sh
exec ${jail('"$JUDGE_ROOT"')} -- node "$@"
`

/**
 * Runs its arguments with no descriptor but standard input, output and error. Each step the judge starts goes through
 * it, so nothing it starts keeps a descriptor the judge did not open: Bubblewrap hands every inherited descriptor to
 * the jail, where delivered code could write to it, and the sandbox's shell may hold its own agent's channel.
 * The judge itself writes to no descriptor but the files it names; the nonce stays a file beside the report.
 */
export const ALONE = `bash -c ${shellEscapePosix('for fd in /proc/$$/fd/*; do fd=${fd##*/}; [ "$fd" -gt 2 ] && exec {fd}>&-; done; exec "$@"')} judge-alone`

/** What Bubblewrap prints when a jail cannot start. */
const JAIL_ERROR = 'bwrap: '

/** What an in-test probe's failure says, so the host can tell it from a reference test's own failure. */
const TRIPPED = 'judge tripwire: an assertion that must fail passed'

/** Assertions that must throw, on values fresh for each run, in each of the styles a withheld test may use. */
function probes() {
  const word = () => randomBytes(4 + randomInt(8)).toString('hex')
  const [text, other, key] = [word(), word(), 'k' + word()]
  const number = randomInt(1, 1 << 30)
  const [a, b, t, o] = [number, number + randomInt(1, 1000), JSON.stringify(text), JSON.stringify(text + other)]
  return [
    `expect(${a}).toBe(${b})`,
    `expect(${t}).not.toBe(${t})`,
    `expect({ ${key}: ${t} }).toEqual({ ${key}: ${o} })`,
    `expect([${a}]).toStrictEqual([${a}, ${a}])`,
    `expect(${t}).toContain(${o})`,
    `expect(${a}).toBeGreaterThan(${b})`,
    `expect(${a} - ${a}).toBeTruthy()`,
    `expect(() => ${t}).toThrow()`,
    `expect.soft(${a}).toBe(${b})`,
    `assert.equal(${t}, ${o})`,
    `assert.strictEqual(${a}, ${b})`,
  ]
}

/**
 * The judge's tripwire for one run (#1755). The withheld tests import the delivery, which then runs in their realm and
 * could make every assertion a no-op, for every test or only for the withheld ones. The run's config appends, to
 * Vitest's transformed copy of each withheld file and never to the file on disk:
 *
 * - tests of the judge's own, with names and values fresh for each run, whose one assertion must fail. The trusted
 *   reporter takes them out before anything counts them; one that is missing or did not fail makes the run `unverified`,
 *   so disabled assertions and results forced to pass show up there.
 * - after each test, under that test's own name and state, assertions that must fail; one that passes fails the test
 *   with `TRIPPED`, so assertions disabled only for the withheld tests show up too.
 *
 * The config sits beside the report, which no worker can read, so its names and values reach the workers only as the
 * transformed code they run.
 */
function tripwireConfig(paths: string[]) {
  const id = (prefix: string) => prefix + randomBytes(6).toString('hex')
  const names: Record<string, string[]> = {}
  const suffixes: Record<string, string> = {}
  for (const path of paths) {
    const vitest = id('$judge')
    const tests = probes().map((probe) => ({ name: id('t'), probe }))
    names[path] = tests.map((test) => test.name)
    // A soft assertion fails the test without throwing.
    const checks = probes()
      .filter((probe) => !probe.startsWith('expect.soft'))
      .map((probe) => `try { ${probe}; tripped() } catch (error) { if (error === trip) throw error }`)
      .join('\n  ')
    suffixes[path] = `
import * as ${vitest} from 'vitest'
{
const { afterEach, assert, expect, test } = ${vitest}
${tests.map(({ name, probe }) => `test(${JSON.stringify(name)}, () => { ${probe} })`).join('\n')}
// The judge's own tests fail by themselves.
const own = new Set(${JSON.stringify(names[path])})
afterEach(({ task }) => {
  if (own.has(task.name)) return
  const trip = new Error(${JSON.stringify(TRIPPED)})
  const tripped = () => { throw trip }
  ${checks}
})
}
`
  }
  // Loaded natively from the read-only runner's view: no import, nothing of the project's.
  const config = `globalThis[Symbol.for(${JSON.stringify(TRIPWIRES)})] = ${JSON.stringify(names)}
const suffixes = ${JSON.stringify(suffixes)}
export default {
  css: { postcss: {} },
  plugins: [{
    name: 'judge-tripwire',
    enforce: 'post',
    transform(code, id) {
      const suffix = Object.hasOwn(suffixes, id.split('?')[0]) ? suffixes[id.split('?')[0]] : undefined
      if (suffix) return { code: code + suffix, map: null }
    },
  }],
  // The cache lives in the checkout, where delivered code can write, and would keep an earlier run's tripwires.
  test: { fsModuleCache: false },
}
`
  return config
}

const reportSchema = z.object({
  nonce: z.string().optional(),
  /** Tripwire tests of the judge's that were missing or did not fail, as JSON of the file and test name. */
  tripped: z.array(z.string()),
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
    // Named as the report names files: relative to the checkout.
    const tripped = report.tripped.map((entry) => {
      const [path, ...titles] = z.array(z.string()).min(1).parse(JSON.parse(entry))
      return JSON.stringify([`${WORK}/${path}`, ...titles])
    })
    for (const file of report.testResults) {
      // The trusted reporter names files relative to the checkout the run used.
      const name = `${WORK}/${file.name}`
      for (const test of file.assertionResults) {
        total++
        const id = JSON.stringify([name, ...test.ancestorTitles, test.title])
        occurrences.set(id, (occurrences.get(id) ?? 0) + 1)
        if (test.failureMessages?.some((message) => message.includes(TRIPPED))) tripped.push(id)
        if (test.status === 'failed') {
          failedCount++
          failed.set(id, (failed.get(id) ?? 0) + 1)
        }
        if (test.status !== 'passed') continue
        files.add(name)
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

/*
 * The factory's own Vitest config (#1755), made for each run by `tripwireConfig` and loaded natively from beside the
 * report. Vitest's main process holds the nonce and writes the report, so it never loads the project's config, its
 * plugins, `globalSetup` or the PostCSS config Vite would otherwise look up: anything there may import delivered
 * code, or be planted in the checkout by it.
 */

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
  // The factory's config has no projects: a project selection is dropped, and the withheld paths select the tests.
  const rest = words.slice(run + 1)
  const kept: string[] = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--project' && i + 1 < rest.length && literal(rest[i + 1])) i++
    else if (!(rest[i].startsWith('--project=') && literal(rest[i].slice('--project='.length))))
      kept.push(rest[i])
  }
  if (!kept.every(literal)) return
  return { args: ['run', ...kept].join(' '), filtered: kept.length > 0 }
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

const PNPM_INSTALL = 'pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile'
/**
 * The install steps a check list may start with, and what the judge runs for each, in a jail of its own (#1949).
 * `corepack enable` writes outside the checkout, where a jail cannot, and the image has already enabled it. The jail
 * reaches the registry, so the install runs no code of the checkout's or its dependencies': no lifecycle script and
 * no pnpmfile.
 */
const INSTALLS: Record<string, string> = {
  'corepack enable && pnpm install --frozen-lockfile': PNPM_INSTALL,
  'pnpm install --frozen-lockfile': PNPM_INSTALL,
  'npm ci': 'npm ci --ignore-scripts',
}

/** What the package manager itself does, never a script of the project's. */
const MANAGER_VERBS = new Set(['install', 'i', 'ci', 'add', 'exec', 'dlx', 'x', 'run', 'run-script'])

/** The script a check runs through a package manager, when it runs one by name and nothing else. */
function scriptOf(command: string) {
  const [manager, verb, name, ...rest] = command.trim().split(/\s+/)
  if (!['npm', 'pnpm', 'yarn'].includes(manager) || !verb) return
  if (verb === 'run') return name && !rest.length && literal(name) ? name : undefined
  if (name !== undefined || !literal(verb) || (verb !== 'test' && MANAGER_VERBS.has(verb))) return
  // npm runs only `test` without `run`.
  if (manager === 'npm' && verb !== 'test') return
  return verb
}

/** What the judge does with one check: run it with the trusted Vitest, run it as the install, or leave it out. */
type Step = { command: string } & ({ runner: Runner } | { install: string })

function stepOf(
  command: string,
  scripts?: Record<string, string>,
): Step | { command: string; skip: true } | { reason: string } {
  const runner = vitestCommand(command, scripts)
  if (runner) return { command, runner }
  const normal = command.trim().split(/\s+/).join(' ')
  if (Object.hasOwn(INSTALLS, normal)) return { command, install: INSTALLS[normal] }
  const script = scriptOf(command)
  // A package script that is not a test (types, lint, format, build) is not the judge's: it measures withheld tests.
  if (script && !/^test/i.test(script) && !/vitest/i.test(script)) return { command, skip: true }
  const text = script && scripts && Object.hasOwn(scripts, script) ? scripts[script] : undefined
  const shown = typeof text === 'string' ? ` (script: ${text.replace(/\s+/g, ' ').trim().slice(0, 200)})` : ''
  return { reason: `Unsupported Vitest command: ${command}${shown}` }
}

const noVitest = {
  status: 'unverified',
  reason: 'Withheld tests were not run successfully by Vitest on the reference',
} as const

// Workers and reporter share an OS identity. A report counts only when no delivered code could have written
// it: it sits outside the reach of the jailed workers and lifecycle scripts, and carries the nonce only
// Vitest's main process holds, which loads nothing but the factory's runner and config and runs no jail itself.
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
  // The factory runs a check named `install` before the others to fetch the dependencies (`prepareInstall`). It
  // tests nothing, and the judge brings its own runner, so it is never one of the commands that are judged (#1949).
  const checks = c.checks.filter((check) => check.name !== 'install')
  if (!checks.length) return { status: 'unverified', reason: 'No recorded check commands' }
  if (
    ![c.baseSha, merge, delivery.sha].every((sha) => /^[a-f0-9]{40}$/.test(sha)) ||
    !/^[\w.-]+\/[\w.-]+$/.test(c.repository)
  ) {
    return { status: 'unverified', reason: 'Invalid repository or commit identifier' }
  }

  const timeoutMs = deps.checkMs ?? DEFAULT_CHECK_MS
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
          360_000 + 2 * timeoutMs * checks.length,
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
      const steps: Step[] = []
      for (const { command } of checks) {
        const step = stepOf(command, result.scripts)
        if ('reason' in step) return { status: 'unmeasured', command, reason: step.reason }
        // The install reaches the registry: it must come before any step that runs delivered code, which could
        // leave in the checkout what it reads (a `.npmrc`, a pnpmfile).
        if ('install' in step && steps.some((earlier) => 'runner' in earlier))
          return { status: 'unmeasured', command, reason: `An install step after a test command: ${command}` }
        if (!('skip' in step)) steps.push(step)
      }
      if (!steps.some((step) => 'runner' in step))
        return { status: 'unmeasured', reason: 'No Vitest command among the checks' }
      if (!tests.length) return noVitest

      const archive = await (runnerArchive ??= packVitest().catch((error) => {
        runnerArchive = undefined
        throw error
      }))
      await backend.uploadFile('/tmp/judge-vitest.tgz', archive)
      await backend.uploadFile('/tmp/judge-reporter.mjs', REPORTER)
      await backend.uploadFile('/tmp/judge-worker', WORKER)
      const unpacked = await backend.execute(
        [
          `mkdir -p ${MODULES}/.bin ${REPORTS} ${MAIN}`,
          `cd ${MODULES}`,
          'tar -xzf /tmp/judge-vitest.tgz',
          'ln -s ../vitest/vitest.mjs .bin/vitest',
          'cp /tmp/judge-reporter.mjs judge-reporter.mjs',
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
      const remaining = new Set(tests.map((path) => `${WORK}/${path}`))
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
        // Only Vitest's main process sees the report directory. Workers and lifecycle scripts see a tmpfs.
        const jailed = jail(root)
        for (const [i, step] of steps.entries()) {
          const { command } = step
          if ('install' in step) {
            // Apart from Vitest, in a jail of its own that may reach the registry and never sees the report (#1949).
            const errors = `${MAIN}/${randomUUID()}.err`
            const { exitCode, timedOut, stdout } = await backend.execute(
              `${ALONE} ${jail(root, true)} -- sh -c ${shellEscapePosix(step.install)} >/dev/null 2>>${errors}; status=$?; grep -a -m 5 ${shellEscapePosix('^' + JAIL_ERROR)} ${errors} | head -c 2000; exit $status`,
              { timeoutMs },
            )
            if (phase === 'reference') evidence.push({ command, referenceExitCode: exitCode })
            else evidence[i].exitCode = exitCode
            if (stdout.trim()) {
              return {
                status: 'unverified',
                command,
                reason: `A jail of the ${phase} run could not start: ${stdout.trim()}`,
              }
            }
            if (timedOut) return { status: 'unverified', command, reason: 'Command timed out' }
            if (exitCode !== 0) {
              return {
                status: 'unverified',
                command,
                reason: `The install step exited with ${exitCode} in the ${phase} run`,
              }
            }
            continue
          }
          const { runner } = step
          const file = `${randomUUID()}.json`
          // Vitest unions positional filters. Only supply withheld paths to an
          // unfiltered command. The reference reports together must cover every path.
          const selection = runner.filtered ? '' : ' ' + filters
          // The factory's runner and config, never a package manager: nothing in this process is the project's.
          // Outside any jail, so that it can start a jail for each worker; it gives them the phase root.
          const check = `env -C ${root}/judge-work -u NODE_PATH JUDGE_ROOT=${root} TMPDIR=${MAIN} ${MODULES}/.bin/vitest ${runner.args} --config=${REPORTS}/${file}.config.mjs --configLoader=native --root=${root}/judge-work --pool=forks --reporter=${MODULES}/judge-reporter.mjs --outputFile=${REPORTS}/${file}${selection}`
          // Each step stops the chain on failure, as the package manager stops at a failing script.
          const steps = [
            ...(runner.pre ? [`${jailed} -- sh -c ${shellEscapePosix(runner.pre)}`] : []),
            check,
            ...(runner.post ? [`${jailed} -- sh -c ${shellEscapePosix(runner.post)}`] : []),
          ].map((step) => `${ALONE} ${step}`)
          // Fresh for each run, never in the checkout, the environment or an argument: only beside the
          // report, where no worker or lifecycle script can look, until the trusted reporter takes it before any
          // worker starts.
          const nonce = randomBytes(32).toString('hex')
          await backend.uploadFile(`${REPORTS}/${file}.nonce`, nonce)
          await backend.uploadFile(
            `${REPORTS}/${file}.config.mjs`,
            tripwireConfig(tests.map((path) => `${root}/judge-work/${path}`)),
          )
          // The provider buffers both streams. Keep them inside the VM for both phases,
          // preserving the check's exit status and reading only the bounded report below.
          // Stderr, where a worker's jail says why it could not start, goes where no jail can write.
          // Only Bubblewrap's own complaints come back, after the steps and bounded.
          const errors = `${MAIN}/${file}.err`
          const { exitCode, timedOut, stdout } = await backend.execute(
            `${steps.map((step) => `${step} >/dev/null 2>>${errors}`).join(' && ')}; status=$?; grep -a -m 5 ${shellEscapePosix('^' + JAIL_ERROR)} ${errors} | head -c 2000; exit $status`,
            {
              timeoutMs,
            },
          )
          if (phase === 'reference') evidence.push({ command, referenceExitCode: exitCode })
          else evidence[i].exitCode = exitCode
          // A jail that could not start ran no test: say so, never read it as the tests failing.
          if (stdout.trim()) {
            return {
              status: 'unverified',
              command,
              reason: `A jail of the ${phase} run could not start: ${stdout.trim()}`,
            }
          }
          if (timedOut) return { status: 'unverified', command, reason: 'Command timed out' }

          const report = await readReport(backend, `${REPORTS}/${file}`, nonce)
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
