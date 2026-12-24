import { randomUUID } from 'node:crypto'
import { shellEscapePosix as quote, type SandboxBackend } from 'loopzero-agents/sandbox'

import { DEFAULT_CHECK_MS, fitToSession } from '../factory/agent-time'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import { QUALITY_GATE_FILES, type EvalCase } from './cases'

/** A trusted case author approves one exact input for one check. Indices are zero-based. */
type Transfer = { from: number; to: number; path: string; executable?: boolean }

export type JudgeCase = Pick<
  EvalCase,
  'id' | 'repository' | 'integrationBranch' | 'baseSha' | 'checks' | 'egress'
> & {
  /** Synthetic cases without a delivered merge use their trusted base. */
  original?: Pick<EvalCase['original'], 'mergedSha'>
  /** Repository-relative paths, bytes and optional Unix permission bits from trusted storage. */
  withheld: ReadonlyArray<{ path: string; content: string | Buffer; mode?: number }>
  /** Independent of evidence artifacts. A missing list shares nothing between checks. */
  transfers?: readonly Transfer[]
}

export type Verdict =
  | { status: 'unjudged' }
  | { status: 'passed' }
  | { status: 'failed'; command: string; exitCode: number; reason?: string }
  | { status: 'too_slow'; command: string }

const REPO = '/tmp/judge-work'
const BUNDLE = '/tmp/delivered.bundle'

const RUNNER_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'vitest.config.*',
  'vite.config.*',
  'jest.config.*',
  'tsconfig*.json',
  '.npmrc',
  'pnpm-workspace.yaml',
]

// Read scripts as data from the trusted tree, never by loading a module from the checkout.
// Follow literal command entry points, including package scripts and their shell wrappers.
// Leave ordinary arguments and application modules imported by a runner on the delivered branch.
const RUNNER_INPUTS = '/tmp/judge-runner-inputs.json'
const runnerPaths = String.raw`
const {execFileSync} = require('node:child_process')
const {basename, dirname, join} = require('node:path').posix
const [ref, checks] = process.argv.slice(1)
const git = (...args) => execFileSync('git', args, {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024})
const files = new Set(git('ls-tree', '-rz', '--name-only', ref).split('\0').filter(Boolean))
const added = new Set(git('diff', '--no-renames', '--diff-filter=A', '--name-only', '-z', ref, 'HEAD').split('\0'))
const read = path => git('show', ref + ':' + path)
const scripts = new Map()
for (const path of files) {
  if (basename(path) !== 'package.json') continue
  const text = read(path).replace(/^\uFEFF/, '')
  // A repository can contain invalid manifests as test data. Let the package manager
  // report an invalid manifest when it actually uses one.
  let manifest
  try { manifest = JSON.parse(text) } catch { continue }
  for (const [name, command] of Object.entries(manifest?.scripts ?? {})) {
    if (typeof command !== 'string') continue
    if (!scripts.has(name)) scripts.set(name, [])
    scripts.get(name).push({dir: dirname(path), command})
  }
}
const pending = JSON.parse(checks).map(command => ({dir: '.', command, recorded: true}))
const seen = new Set()
for (const item of pending) {
  let dir = item.dir
  const words = item.command.match(/"[^"]*"|'[^']*'|[^\s;&|"'()]+|[;&|()\n]/g) ?? []
  let entry = true
  for (const token of words) {
    const word = token.replace(/^(['"])(.*)\1$/, '$2')
    if (/^[;&|()\n]$/.test(word)) { entry = true; continue }
    for (const name of [word, 'pre' + word, 'post' + word]) {
      pending.push(...(scripts.get(name) ?? []))
      scripts.delete(name)
    }
    if (word === 'cd') { entry = 'cd'; continue }
    if (entry === 'cd') { dir = join(dir, word); entry = false; continue }
    if (entry === 'inline') { pending.push({dir, command: word}); entry = false; continue }
    if (entry === 'shell' && word === '-c') { entry = 'inline'; continue }
    if (/^(?:sh|bash|dash|zsh)$/.test(basename(word))) { entry = 'shell'; continue }
    if (/^(?:node|tsx|ts-node|bun|python3?|ruby|source|\.|--config|-c)$/.test(basename(word))) {
      entry = 'file'
      continue
    }
    if (/^--config=/.test(word)) entry = '--config'
    else if (/^-|^\w+=/.test(word)) continue
    const path = join(dir, word.replace(/^--config=/, ''))
    const shell = entry === 'shell' || /\.(?:ba|z)?sh$/.test(path)
    const runner = entry && (entry !== true || word.includes('/'))
    entry = false
    if (!runner || seen.has(path)) continue
    // A recorded command may exercise a newly delivered executable. A trusted wrapper
    // must never resolve a missing helper to a candidate-supplied file.
    if (!files.has(path) && item.recorded) continue
    seen.add(path)
    if (!files.has(path) && !added.has(path)) continue
    process.stdout.write(path + '\0')
    if (files.has(path) && (shell || !basename(path).includes('.'))) pending.push({dir, command: read(path)})
  }
}
require('node:fs').writeFileSync('${RUNNER_INPUTS}', JSON.stringify([...seen]))
`

/** Setup failures belong to the caller, never to a recorded check. */
async function setup(backend: SandboxBackend, command: string) {
  const result = await backend.execute(command)
  if (result.timedOut || result.exitCode !== 0) {
    if (result.stderr.startsWith('Judge transfer conflict: ')) throw new Error(result.stderr.trim())
    throw new Error(
      `Judge setup failed: ${command} (${result.timedOut ? 'timeout' : result.exitCode})`,
    )
  }
  return result.stdout
}

async function checkout(backend: SandboxBackend, c: JudgeCase, bundle: Buffer) {
  const git = `git -C ${REPO}`
  const origin = quote(`https://github.com/${c.repository}.git`)
  if (!/^[a-f0-9]{40}$/.test(c.baseSha)) throw new Error('Invalid case base commit')
  const mergedSha = c.original?.mergedSha
  const reference = mergedSha === undefined || mergedSha === '0'.repeat(40) ? c.baseSha : mergedSha
  if (!/^[a-f0-9]{40}$/.test(reference)) throw new Error('Invalid case reference commit')
  const commits = reference === c.baseSha ? c.baseSha : `${c.baseSha} ${reference}`
  await setup(
    backend,
    `git init -q ${REPO} && ${git} fetch --depth=1 ${origin} ${commits} && ${git} checkout --detach ${c.baseSha}`,
  )
  // Recorded checks compare against origin/<branch> as it was when the case started.
  const baseRef = quote(`refs/remotes/origin/${c.integrationBranch}`)
  await setup(backend, `${git} update-ref ${baseRef} ${c.baseSha}`)
  await backend.uploadFile(BUNDLE, bundle)
  // Unbundle verifies prerequisites and imports objects without installing any supplied refs.
  const refs = await setup(backend, `${git} bundle unbundle ${BUNDLE}`)
  const heads = new Set(
    refs
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[0]),
  )
  const [head] = heads
  if (heads.size !== 1 || !/^[a-f0-9]{40}$/.test(head))
    throw new Error('Expected one delivered head')
  await setup(
    backend,
    `${git} merge-base --is-ancestor HEAD ${head} && ${git} checkout --detach ${head}`,
  )
  // Include additions and deletions at every workspace depth. Keep candidate paths out of the shell.
  const patterns = RUNNER_FILES.map((name) => quote(`:(glob)**/${name}`)).join(' ')
  const paths = '/tmp/judge-runner-files'
  const commands = quote(JSON.stringify(c.checks.map((check) => check.command)))
  await setup(
    backend,
    `${git} diff --no-renames --name-only -z HEAD ${reference} -- ${patterns} > ${paths} && ` +
      `(cd ${REPO} && node -e ${quote(runnerPaths)} ${reference} ${commands}) >> ${paths} && ` +
      `(test ! -s ${paths} || ${git} --literal-pathspecs restore --source=${reference} --worktree --pathspec-from-file=${paths} --pathspec-file-nul)`,
  )
}

async function restore(backend: SandboxBackend, files: JudgeCase['withheld']) {
  for (const { path, content, mode = 0o644 } of files) {
    const parts = path.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..' || part === '.git')) {
      throw new Error('Invalid withheld file path')
    }
    // Replace symlinks before descending into each directory. No candidate process has run yet.
    let dir = REPO
    const steps = parts.slice(0, -1).map((part) => {
      dir += '/' + part
      const p = quote(dir)
      return `(if [ -L ${p} ] || [ ! -d ${p} ]; then rm -f -- ${p} && mkdir -- ${p}; fi)`
    })
    const target = `${REPO}/${path}`
    await setup(backend, [...steps, `rm -rf -- ${quote(target)}`].join(' && '))
    await backend.uploadFile(target, content)
    await setup(backend, `chmod ${(mode & 0o777).toString(8)} -- ${quote(target)}`)
  }
}

const OUTPUTS = '/tmp/judge-outputs.gz'

// Both ends run inside sandboxes. The receiving sandbox treats even the list of paths as
// untrusted. Add new regular files without replacing the checkout, tests or tool configuration.
const transfer = String.raw`
const fs = require('node:fs')
const zlib = require('node:zlib')
const [mode, archive, policy] = process.argv.slice(1)
const inputs = new Map(JSON.parse(policy))
// Only the receiving sandbox still has a trusted list. A producer has already run candidate code.
const runners = mode === 'load' ? new Set(JSON.parse(fs.readFileSync('${RUNNER_INPUTS}', 'utf8'))) : new Set()
// A new manifest or ignore file can change a check even when no existing file is replaced.
const protectedFiles = [
  ${QUALITY_GATE_FILES.join(',')},
  ${RUNNER_FILES.map((glob) => new RegExp('^' + glob.replaceAll('.', '\\.').replaceAll('*', '.*') + '$', 's')).join(',')},
  /^\..*ignore$/, /^\.gitattributes$/, /^\..+rc(?:\..+)?$/, /^\.env(?:\..*)?$/,
  /^(?:playwright|babel|webpack|rollup)\.config\..+$/, /^(?:biome|turbo)\.jsonc?$/,
]
function allowed(path) {
  if (!inputs.has(path) || runners.has(path) || typeof path !== 'string' || path.includes('\0')) return false
  const parts = path.split('/')
  if (parts.some(p => ['', '.', '..', '.git', 'node_modules', '.turbo', '.cache'].includes(p))) return false
  return !parts.some(part => protectedFiles.some(pattern => pattern.test(part)))
}
function conflict(path) {
  console.error('Judge transfer conflict: ' + path)
  process.exit(1)
}
if (mode === 'save') {
  const entries = []
  for (const path of inputs.keys()) {
    if (!allowed(path)) continue
    let stat
    try {
      stat = fs.lstatSync(path, {throwIfNoEntry: false})
    } catch (error) {
      if (error.code === 'ENOTDIR') conflict(path)
      throw error
    }
    if (stat?.isFile() && fs.realpathSync(path) === process.cwd() + '/' + path)
      entries.push([path, fs.readFileSync(path, 'base64'), stat.mode & 0o111])
  }
  if (entries.length) {
    const bytes = zlib.gzipSync(JSON.stringify(entries))
    fs.writeFileSync(archive, bytes)
    console.log(bytes.length)
  } else console.log(0)
} else {
  function destination(path, create) {
    const parts = path.split('/')
    if (path.includes('\0') || parts.some(p => ['', '.', '..'].includes(p))) conflict(path)
    let dir = '.'
    for (const part of parts.slice(0, -1)) {
      dir += '/' + part
      const stat = fs.lstatSync(dir, {throwIfNoEntry: false})
      if (!stat) {
        if (!create) return
        fs.mkdirSync(dir)
      } else if (!stat.isDirectory()) conflict(path)
    }
    if (fs.lstatSync(path, {throwIfNoEntry: false})) conflict(path)
  }
  if (mode === 'check') {
    for (const path of inputs.keys()) {
      const parts = path.split('/')
      while (parts.length > 1) {
        parts.pop()
        if (inputs.has(parts.join('/'))) conflict(path)
      }
      destination(path, false)
    }
    process.exit(0)
  }
  const entries = JSON.parse(zlib.gunzipSync(fs.readFileSync(archive), {maxOutputLength: 268435456}))
  fs.unlinkSync(archive)
  for (const [path, data, execute] of entries) {
    if (!allowed(path)) continue
    destination(path, true)
    fs.writeFileSync(path, Buffer.from(data, 'base64'), {flag: 'wx', mode: 0o644 | (inputs.get(path) ? execute & 0o111 : 0)})
  }
}
`

function transferCommand(mode: 'save' | 'load' | 'check', rules: Transfer[]) {
  const policy = rules.map(({ path, executable }) => [path, executable === true])
  return `(cd ${REPO} && node -e ${quote(transfer)} ${mode} ${OUTPUTS} ${quote(JSON.stringify(policy))})`
}

/** Read bounded chunks even on providers that only support command output and uploads. */
async function saveOutputs(backend: SandboxBackend, rules: Transfer[]) {
  const measured = (await setup(backend, transferCommand('save', rules))).trim()
  const size = Number(measured)
  if (!/^\d+$/.test(measured) || size > 64 * 1024 * 1024)
    throw new Error('Invalid or oversized judge output archive')
  const chunks: Buffer[] = []
  const block = 384 * 1024
  for (let i = 0; i * block < size; i++) {
    const data = await setup(
      backend,
      `dd if=${OUTPUTS} bs=${block} skip=${i} count=1 status=none | base64 -w0`,
    )
    const expected = Math.min(block, size - i * block)
    if (data.length !== 4 * Math.ceil(expected / 3))
      throw new Error('Incomplete judge output archive')
    chunks.push(Buffer.from(data, 'base64'))
  }
  const bytes = Buffer.concat(chunks)
  if (bytes.length !== size) throw new Error('Incomplete judge output archive')
  return bytes
}

// Only the exit status and timeout decide the verdict. Attach bounded diagnostics on failure.
function failure(
  command: string,
  result: Awaited<ReturnType<SandboxBackend['execute']>>,
  preparing = false,
): Verdict | undefined {
  if (result.timedOut) return { status: 'too_slow', command }
  if (result.exitCode === 0) return
  const detail = [result.stderr, result.stdout]
    .map((text) => text.trim().slice(0, 2000))
    .filter(Boolean)
    .join('\n')
  const reason = preparing
    ? ['Dependency preparation failed under the reference configuration', detail]
        .filter(Boolean)
        .join('\n')
    : detail
  return { status: 'failed', command, exitCode: result.exitCode, ...(reason && { reason }) }
}

/** Judge a single delivered branch. Only the sandbox sees or runs its contents. */
export async function judgeCase(
  deps: { sandbox: IsolatedSandboxProvider; checkMs?: number },
  c: JudgeCase,
  bundle: Buffer,
): Promise<Verdict> {
  if (!c.checks.length) return { status: 'unjudged' }
  // Never carry a writable filesystem, a package cache or a running process across checks.
  let preparePnpm = false
  const transfers = c.transfers ?? []
  const outputs = new Map<number, Buffer>()
  for (const [index, { name, command }] of c.checks.entries()) {
    const sandbox = await createIsolatedSandbox(deps.sandbox, {
      owner: { owner: 'eval', caseId: c.id, runId: randomUUID() },
      timeoutMs: fitToSession(DEFAULT_TIMEOUTS, deps.sandbox.maxSessionMs).sandboxMs,
      egress: ['github.com', 'registry.npmjs.org', ...c.egress].map((domain) => ({ domain })),
    })
    try {
      const { backend } = sandbox
      await checkout(backend, c, bundle)
      // Recreate the recorded pnpm dependencies without re-running the earlier build or its hooks.
      if (preparePnpm) {
        const install = 'pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile'
        const prepared = await backend.execute(`cd ${REPO} && ${install}`, {
          timeoutMs: deps.checkMs ?? DEFAULT_CHECK_MS,
        })
        const failed = failure(install, prepared, true)
        if (failed) return failed
      }
      await restore(backend, c.withheld)
      // Check declarations together, even when a producer omitted a protected file or sent nothing.
      const incoming = transfers.filter((rule) => rule.to === index)
      if (incoming.length) await setup(backend, transferCommand('check', incoming))
      // Filter again on receipt. The producer can forge any part of its archive.
      for (const [from, bytes] of outputs) {
        const inputs = incoming.filter((rule) => rule.from === from)
        if (!inputs.length) continue
        await backend.uploadFile(OUTPUTS, bytes)
        await setup(backend, transferCommand('load', inputs))
        if (!transfers.some((rule) => rule.from === from && rule.to > index)) outputs.delete(from)
      }
      const result = await backend.execute(`cd ${REPO} && ${command}`, {
        timeoutMs: deps.checkMs ?? DEFAULT_CHECK_MS,
      })
      const failed = failure(command, result)
      if (failed) return failed
      const outgoing = transfers.filter(
        (rule) => rule.from === index && rule.to > index && rule.to < c.checks.length,
      )
      if (outgoing.length) {
        const bytes = await saveOutputs(backend, outgoing)
        if (bytes.length) outputs.set(index, bytes)
      }
    } finally {
      await sandbox.stop()
    }
    if (
      name === 'install' &&
      /^(?:corepack enable && )?pnpm install --frozen-lockfile(?: && |$)/.test(command)
    ) {
      preparePnpm = true
    }
  }
  return { status: 'passed' }
}
