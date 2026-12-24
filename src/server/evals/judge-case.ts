import { randomUUID } from 'node:crypto'

import { shellEscapePosix } from 'loopzero-agents/sandbox'

import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { uploadChangesetCheck } from '../factory/changeset-check'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'

export type Delivery = { bundle: Buffer; sha: string }
export type Judgement =
  | { status: 'passed' | 'unjudged' }
  | { status: 'unmeasured'; reason: string }
  | { status: 'failed'; reason: string; command?: string; exitCode?: number }
  | { status: 'too_slow'; command: string }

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

const heads = git('bundle', 'unbundle', '../delivery.bundle').toString().split('\n')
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
git('checkout', '--force', '--detach', head)
console.log(JSON.stringify({ ready: true }))
`

/** Judge only the recorded checks. runChecks retries failures, which would lose the first exit. */
export async function judgeCase(
  deps: { sandbox: IsolatedSandboxProvider; checkMs?: number },
  c: EvalCase,
  delivery: Delivery,
): Promise<Judgement> {
  const merge = c.original.mergedSha
  if (/^0{40}$/.test(merge))
    return { status: 'unmeasured', reason: 'No reference merge for this case' }
  if (!c.checks.length) return { status: 'unjudged' }
  if (
    ![c.baseSha, merge, delivery.sha].every((sha) => /^[a-f0-9]{40}$/.test(sha)) ||
    !/^[\w.-]+\/[\w.-]+$/.test(c.repository)
  ) {
    return { status: 'failed', reason: 'Invalid repository or commit identifier' }
  }

  const timeoutMs = deps.checkMs ?? DEFAULT_CHECK_MS
  const dir = '/tmp/judge-work'
  try {
    const sandbox = await createIsolatedSandbox(deps.sandbox, {
      owner: { owner: 'eval', caseId: c.id, runId: randomUUID() },
      egress: ['github.com', 'registry.npmjs.org', ...c.egress].map((domain) => ({ domain })),
      timeoutMs: Math.min(
        deps.sandbox.maxSessionMs ?? Infinity,
        180_000 + timeoutMs * c.checks.length,
      ),
    })
    try {
      const { backend } = sandbox
      await backend.uploadFile('/tmp/prepare.cjs', PREPARE)
      await backend.uploadFile('/tmp/delivery.bundle', delivery.bundle)
      const prepared = await backend.execute(
        `mkdir ${dir} && cd ${dir} && node ../prepare.cjs https://github.com/${c.repository}.git ${c.baseSha} ${merge} ${delivery.sha} ${shellEscapePosix(c.integrationBranch)}`,
        { timeoutMs: 180_000 },
      )
      if (prepared.timedOut || prepared.exitCode !== 0) {
        return { status: 'failed', reason: 'Could not prepare the reference checkout and delivery' }
      }
      const result = JSON.parse(prepared.stdout)
      if (result.reason) return { status: 'unmeasured', reason: result.reason }
      if (result.ready !== true) throw new Error('Incomplete judge checkout')
      await uploadChangesetCheck(backend, c.checks)
      for (const { command } of c.checks) {
        const run = await backend.execute(`cd ${dir} && ${command}`, { timeoutMs })
        if (run.timedOut) return { status: 'too_slow', command }
        if (run.exitCode !== 0) {
          return {
            status: 'failed',
            command,
            exitCode: run.exitCode,
            reason: `${command} exited ${run.exitCode}`,
          }
        }
      }
      return { status: 'passed' }
    } finally {
      await sandbox.stop()
    }
  } catch (error) {
    return { status: 'failed', reason: String(error) }
  }
}
