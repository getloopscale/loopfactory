import { randomUUID } from 'node:crypto'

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
const { lstatSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const [url, base, merge, delivered] = process.argv.slice(2)
const extensions = new Set(${JSON.stringify(SOURCE_EXTENSIONS)})
const testFile = ${TEST_FILE}
function git(...args) {
  return execFileSync('git', args, { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
}
function list(...args) {
  return new TextDecoder('utf-8', { fatal: true }).decode(git(...args)).split('\0').filter(Boolean)
}
function refuse(path) {
  console.log(JSON.stringify({ reason: 'Cannot safely overlay ' + path }))
  process.exit(0)
}

git('init', '-q')
git('remote', 'add', 'origin', url)
git('fetch', '--no-tags', 'origin', base, merge)
git('checkout', '--detach', base)
const tests = []
const overlay = []
for (const path of list('diff', '--name-only', '-z', '--no-renames', base, merge, '--')) {
  const name = basename(path)
  if (testFile.test(name)) {
    tests.push(path)
    continue
  }
  if (!extensions.has(extname(name)) || testFile.test(path) || /config|setup/i.test(name)) refuse(path)
  overlay.push(path)
}

for (const path of list('ls-tree', '-r', '-z', '--name-only', merge)) {
  const name = basename(path)
  if (name !== 'package.json' && !/config/i.test(name)) continue
  const text = git('cat-file', 'blob', merge + ':' + path).toString()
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
    const entry = list('ls-tree', '-z', tree).find(row => row.slice(row.indexOf('\t') + 1) === part)
    if (!entry) return
    const [mode, type, id] = entry.slice(0, entry.indexOf('\t')).split(' ')
    if (i < parts.length - 1) {
      if (type !== 'tree') return
      tree = id
    } else {
      if (type === 'tree') return
      if (mode !== '100644' && mode !== '100755') throw Error('Unsupported file: ' + path)
      return { data: git('cat-file', 'blob', id), mode: parseInt(mode, 8) & 0o777 }
    }
  }
}

function copy(commit, path) {
  const file = fileAt(commit, path)
  let dir = '.'
  for (const part of path.split('/').slice(0, -1)) {
    dir += '/' + part
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) mkdirSync(dir)
    else if (!stat.isDirectory()) throw Error('Unsafe parent: ' + dir)
  }
  rmSync(path, { force: true })
  if (file) writeFileSync(path, file.data, { flag: 'wx', mode: file.mode })
}

for (const path of tests) copy(merge, path)
const heads = git('bundle', 'unbundle', '../delivery.bundle').toString().split('\n')
if (!heads.some(line => line.startsWith(delivered + ' ')) ||
    git('cat-file', '-t', delivered).toString().trim() !== 'commit') throw Error('Missing delivered commit')
for (const path of overlay) copy(delivered, path)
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
        `mkdir ${dir} && cd ${dir} && node ../prepare.cjs https://github.com/${c.repository}.git ${c.baseSha} ${merge} ${delivery.sha}`,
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
