import { randomUUID } from 'node:crypto'

import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import { z } from 'zod'

import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { uploadChangesetCheck } from '../factory/changeset-check'
import { CHANGESET_CHECK_PATH } from '../factory/changesets'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'

export type Delivery = { bundle: Buffer; sha: string }
type Evidence = { command: string; referenceExitCode: number; exitCode?: number }
export type Judgement = { evidence?: Evidence[]; reason: string; command?: string } & (
  | { status: 'unverified' }
  | {
      status: 'failed'
      exitCode?: number
      /** Reference occurrences that did not succeed, including the missing subset. */
      failedTestIds: string[]
      missingTestIds?: string[]
    }
)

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
// Ask the installed npm parser which words are positional. Option values may themselves
// be script names. This reads CLI definitions only and never invokes a recorded check.
function npmScripts() {
  const fs = require('node:fs')
  if (!fs.existsSync('../../npm-commands.json')) return {}
  const commands = JSON.parse(fs.readFileSync('../../npm-commands.json'))
  const cli = execFileSync('sh', ['-c', 'command -v npm'], { encoding: 'utf8' }).trim()
  const fromNpm = require('node:module').createRequire(fs.realpathSync(cli))
  const { definitions, shorthands } = fromNpm('@npmcli/config/lib/definitions')
  const types = Object.fromEntries(Object.entries(definitions).map(([key, def]) => [key, def.type]))
  const nopt = fromNpm('nopt')
  return Object.fromEntries(commands.map(command => {
    const words = command.split(/[ \t]+/)
    const [verb, name] = nopt(types, shorthands, words, 1).argv.remain
    return [command, verb === 'run' || verb === 'run-script' ? name : verb]
  }))
}
console.log(JSON.stringify({ head, tests: tests.filter(path => fileAt(merge, path)), scripts, npm: npmScripts() }))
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

async function readReport(backend: SandboxBackend, path: string) {
  // A transport failure says nothing about the tests. Let the caller report it separately.
  let bytes: Buffer
  if ('downloadFile' in backend && typeof backend.downloadFile === 'function') {
    bytes = await backend.downloadFile(path)
  } else {
    // Text backends decode stdout before returning it. Carry bytes as ASCII and
    // end with a non-base64 marker so an output limit cannot silently cut the report.
    const result = await backend.execute(`base64 -w0 < ${path} && printf .`, { timeoutMs: 10_000 })
    if (result.timedOut || result.exitCode !== 0) throw new Error('Could not read Vitest report')
    bytes = Buffer.from(result.stdout.slice(0, -1), 'base64')
    if (bytes.toString('base64') + '.' !== result.stdout) return undefined
  }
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

// Keep the package manager's environment and lifecycle hooks. Forwarded arguments cannot
// override scalar flags already in a script, so replace those flags for this invocation only.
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

function withoutJudgeOptions(args: string) {
  return args
    .replace(/\s+--(?:no-)?run(?:=\S+)?(?=\s|$)/g, '')
    .replace(/\s+--(?:pool|reporters?|output(?:File|-file)(?:\.[\w-]+)?)(?:=|\s+)\S+/g, '')
}

// Keep the separator and everything after it opaque to option normalization.
function splitOptions(args: string) {
  const at = args.search(/\s+--(?=\s|$)/)
  return at < 0 ? [args, ''] : [args.slice(0, at), args.slice(at)]
}

function packageScript(command: string, scripts: Record<string, string>, npmName?: string) {
  if (!/^(npm|pnpm|yarn)(?:[ \t]+[\w./=@:-]+)+$/.test(command)) return
  if (npmName && command.startsWith('npm')) {
    const [invocation, args] = splitOptions(command)
    return { manager: 'npm', invocation, name: npmName, args }
  }
  const words = command.split(/[ \t]+/)
  // Keep manager options verbatim. A separate value can follow a flag on either side
  // of "run". Stop at the trusted script, never at a name in its forwarded arguments.
  let i = 1
  let explicitRun = false
  while (i < words.length) {
    const word = words[i]
    if (word === '--') return
    if (word.startsWith('-')) {
      i++
      const value = words[i]
      if (
        value &&
        !word.includes('=') &&
        !value.startsWith('-') &&
        (explicitRun || value !== 'run') &&
        !Object.hasOwn(scripts, value)
      )
        i++
    } else if (!explicitRun && (word === 'run' || (words[0] === 'npm' && word === 'run-script'))) {
      explicitRun = true
      i++
    } else break
  }
  const name = words[i]
  if (!name || !Object.hasOwn(scripts, name)) return
  return {
    manager: words[0],
    invocation: words.slice(0, i + 1).join(' '),
    name,
    args: i + 1 < words.length ? ' ' + words.slice(i + 1).join(' ') : '',
  }
}

// Only simple direct invocations and trusted scripts with shell-free arguments are supported.
function vitestCommand(command: string, scripts: Record<string, string> = {}, npmName?: string) {
  const direct =
    /^(?:pnpm (?:exec )?|npx (?:--no-install )?|yarn |(?:\.\/)?node_modules\/\.bin\/)?vitest(?:[ \t]+[\w./=@:-]+)*$/
  const script = direct.test(command) ? undefined : packageScript(command, scripts, npmName)
  const source = script ? scripts[script.name] : command
  if (typeof source !== 'string' || !direct.test(source)) return
  const [options, tail] = splitOptions(source)
  const normalized = withoutJudgeOptions(options).replace(
    /^npx vitest\b/,
    'npx --no-install vitest',
  )
  let runner = normalized
  let suffix = tail
  if (script) {
    const { invocation, manager, name, args } = script
    runner = invocation
    let forwarded = args
    if (manager === 'npm') {
      // npm consumes options up to its own separator. Only the remainder reaches Vitest.
      const [npmOptions, rest] = splitOptions(args)
      runner += npmOptions + ' --'
      forwarded = rest.replace(/^\s+--/, '')
    }
    // Arguments appended to a script already ending in -- are positional too.
    const [flags, positional] = splitOptions(tail + forwarded)
    runner += withoutJudgeOptions(flags)
    suffix = positional
    if (normalized !== source)
      runner = `node -e ${shellEscapePosix(RUN_SCRIPT)} -- ${shellEscapePosix(name)} ${shellEscapePosix(normalized)} ${runner}`
  }
  if (!/\bvitest\s+run(?:\s|$)/.test(normalized)) runner += ' --run'
  return { prefix: runner, suffix }
}

const noVitest = {
  status: 'unverified',
  reason: 'Withheld tests were not run successfully by Vitest on the reference',
} as const

// Workers and reporter share an OS identity. Even a complete report is advisory only.
type JudgeDeps = {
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
    const sandbox = await createIsolatedSandbox(
      deps.sandbox,
      {
        owner: { owner: 'eval', caseId: c.id, runId: randomUUID() },
        egress: ['github.com', 'registry.npmjs.org', ...c.egress].map((domain) => ({ domain })),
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
      // Only options preceding the script name need npm's argument parser.
      const npmCommands = c.checks
        .map(({ command }) => command)
        .filter((command) => /^npm[ \t]+(?:run(?:-script)?[ \t]+)?-/.test(command))
      if (npmCommands.length)
        await backend.uploadFile('/tmp/npm-commands.json', Buffer.from(JSON.stringify(npmCommands)))
      await backend.uploadFile('/tmp/prepare.cjs', PREPARE)
      await backend.uploadFile('/tmp/delivery.bundle', delivery.bundle)
      const prepared = await backend.execute(
        `mkdir -p ${referenceRoot}/judge-work ${referenceRoot}/home ${candidateRoot}/home && cd ${referenceRoot}/judge-work && node ../../prepare.cjs https://github.com/${c.repository}.git ${c.baseSha} ${merge} ${delivery.sha} ${shellEscapePosix(c.integrationBranch)}`,
        { timeoutMs: 180_000 },
      )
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
      const runners = c.checks.map(({ command }) =>
        vitestCommand(command, result.scripts, result.npm?.[command]),
      )
      if (!tests.length || !runners.some(Boolean)) return noVitest

      const filters = tests.map((path) => shellEscapePosix('./' + path)).join(' ')
      await uploadChangesetCheck(backend, c.checks)
      const references = new Map<number, NonNullable<Awaited<ReturnType<typeof readReport>>>>()
      const remaining = new Set(tests.map((path) => dir + '/' + path))
      for (const phase of ['reference', 'candidate'] as const) {
        const root = phase === 'reference' ? referenceRoot : candidateRoot
        if (phase === 'candidate') {
          const checkout = await backend.execute(
            `cd ${root}/judge-work && git checkout --force --detach ${result.head}`,
            { timeoutMs: 180_000 },
          )
          if (checkout.timedOut || checkout.exitCode !== 0)
            return { status: 'unverified', reason: 'Could not apply the delivery' }
        }
        // Give both runs the same absolute test IDs but disjoint writable storage, even
        // for builds outside the checkout. Each command sees its own phase's prior output.
        const isolate = [
          'bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc',
          `--bind ${root} /tmp --ro-bind-try ${CHANGESET_CHECK_PATH} ${CHANGESET_CHECK_PATH}`,
          '--setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv XDG_CACHE_HOME /tmp/home/.cache',
          '--setenv COREPACK_HOME /tmp/home/.cache/node/corepack',
          `--chdir ${dir} -- sh -c`,
        ].join(' ')
        for (const [i, { command }] of c.checks.entries()) {
          const runner = runners[i]
          const file = `${randomUUID()}.json`
          const check = runner
            ? `${runner.prefix} --pool=forks --reporter=json --outputFile=/tmp/${file} ${filters}${runner.suffix}`
            : command
          const { exitCode, timedOut } = await backend.execute(
            `${isolate} ${shellEscapePosix(check)}`,
            {
              timeoutMs,
            },
          )
          if (phase === 'reference') evidence.push({ command, referenceExitCode: exitCode })
          else evidence[i].exitCode = exitCode
          if (timedOut) return { status: 'unverified', command, reason: 'Command timed out' }
          if (!runner) continue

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
    return { status: 'unverified', reason: String(error) }
  }
}
