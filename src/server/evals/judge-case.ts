import { randomUUID } from 'node:crypto'
import { shellEscapePosix as quote, type SandboxBackend } from 'loopzero-agents/sandbox'

import { DEFAULT_CHECK_MS, fitToSession } from '../factory/agent-time'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import { QUALITY_GATE_FILES, type EvalCase } from './cases'

export type JudgeCase = Pick<
  EvalCase,
  'id' | 'repository' | 'integrationBranch' | 'baseSha' | 'checks' | 'egress'
> & {
  /** Repository-relative paths and bytes supplied by trusted case storage. */
  withheld: ReadonlyArray<{ path: string; content: string | Buffer }>
}

export type Verdict =
  | { status: 'unjudged' }
  | { status: 'passed' }
  | { status: 'failed'; command: string; exitCode: number }
  | { status: 'too_slow'; command: string }

const REPO = '/tmp/judge-work'
const BUNDLE = '/tmp/delivered.bundle'

/** Setup failures belong to the caller, never to a recorded check. */
async function setup(backend: SandboxBackend, command: string) {
  const result = await backend.execute(command)
  if (result.timedOut || result.exitCode !== 0) {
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
  await setup(
    backend,
    `git init -q ${REPO} && ${git} fetch --depth=1 ${origin} ${c.baseSha} && ${git} checkout --detach ${c.baseSha}`,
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
}

async function restore(backend: SandboxBackend, files: JudgeCase['withheld']) {
  for (const { path, content } of files) {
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
  }
}

const OUTPUTS = '/tmp/judge-outputs.gz'

// Both ends run inside sandboxes. The receiving sandbox treats even the list of paths as
// untrusted. Add new regular files without replacing the checkout, tests or tool configuration.
const transfer = String.raw`
const fs = require('node:fs')
const zlib = require('node:zlib')
const [mode, archive] = process.argv.slice(1)
// A new manifest or ignore file can change a check even when no existing file is replaced.
const protectedFiles = [
  ${QUALITY_GATE_FILES.join(',')},
  /^package\.json$/, /^(?:package-lock|npm-shrinkwrap)\.json$/, /^(?:pnpm-lock\.yaml|yarn\.lock)$/,
  /^\..*ignore$/, /^\.gitattributes$/, /^\..+rc(?:\..+)?$/, /^\.env(?:\..*)?$/,
  /^(?:jest|playwright|babel|webpack|rollup)\.config\..+$/, /^(?:biome|turbo)\.jsonc?$/,
]
function allowed(path) {
  if (typeof path !== 'string' || path.includes('\0')) return false
  const parts = path.split('/')
  if (parts.some(p => ['', '.', '..', '.git', 'node_modules', '.turbo', '.cache'].includes(p))) return false
  return !parts.some(part => protectedFiles.some(pattern => pattern.test(part)))
}
if (mode === 'save') {
  const files = require('node:child_process').execFileSync('git',
    ['ls-files', '--others', '--exclude=node_modules/', '-z'], {encoding: 'utf8', maxBuffer: 16777216})
  const entries = []
  for (const path of files.split('\0')) {
    if (!allowed(path)) continue
    const stat = fs.lstatSync(path)
    if (stat.isFile()) entries.push([path, fs.readFileSync(path, 'base64'), stat.mode & 0o111])
  }
  if (entries.length) {
    const bytes = zlib.gzipSync(JSON.stringify(entries))
    fs.writeFileSync(archive, bytes)
    console.log(bytes.length)
  } else console.log(0)
} else {
  const entries = JSON.parse(zlib.gunzipSync(fs.readFileSync(archive), {maxOutputLength: 268435456}))
  next: for (const [path, data, execute] of entries) {
    if (!allowed(path)) continue
    let dir = '.'
    for (const part of path.split('/').slice(0, -1)) {
      dir += '/' + part
      const stat = fs.lstatSync(dir, {throwIfNoEntry: false})
      if (!stat) fs.mkdirSync(dir)
      else if (!stat.isDirectory()) continue next
    }
    if (!fs.lstatSync(path, {throwIfNoEntry: false}))
      fs.writeFileSync(path, Buffer.from(data, 'base64'), {flag: 'wx', mode: 0o644 | (execute & 0o111)})
  }
}
`

function transferCommand(mode: 'save' | 'load') {
  return `(cd ${REPO} && node -e ${quote(transfer)} ${mode} ${OUTPUTS})`
}

/** Read bounded chunks even on providers that only support command output and uploads. */
async function saveOutputs(backend: SandboxBackend) {
  const measured = (await setup(backend, transferCommand('save'))).trim()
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

/** Judge a single delivered branch. Only the sandbox sees or runs its contents. */
export async function judgeCase(
  deps: { sandbox: IsolatedSandboxProvider; checkMs?: number },
  c: JudgeCase,
  bundle: Buffer,
): Promise<Verdict> {
  if (!c.checks.length) return { status: 'unjudged' }
  // Never carry a writable filesystem, a package cache or a running process across checks.
  let preparePnpm = false
  let outputs: Buffer | undefined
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
        await setup(
          backend,
          `cd ${REPO} && pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile`,
        )
      }
      await restore(backend, c.withheld)
      if (outputs?.length) {
        await backend.uploadFile(OUTPUTS, outputs)
        await setup(backend, transferCommand('load'))
      }
      const { timedOut, exitCode } = await backend.execute(`cd ${REPO} && ${command}`, {
        timeoutMs: deps.checkMs ?? DEFAULT_CHECK_MS,
      })
      if (timedOut) return { status: 'too_slow', command }
      if (exitCode !== 0) return { status: 'failed', command, exitCode }
      if (index + 1 < c.checks.length) {
        outputs = await saveOutputs(backend)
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
