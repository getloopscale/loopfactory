import { randomUUID } from 'node:crypto'
import { shellEscapePosix as quote, type SandboxBackend } from 'loopzero-agents/sandbox'

import { DEFAULT_CHECK_MS, fitToSession } from '../factory/agent-time'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import type { EvalCase } from './cases'

export type JudgeCase = Pick<
  EvalCase,
  'id' | 'repository' | 'integrationBranch' | 'baseSha' | 'checks' | 'egress'
> & {
  original: Pick<EvalCase['original'], 'mergedSha'>
  /** Repository-relative paths, bytes and optional Unix permission bits from trusted storage. */
  withheld: ReadonlyArray<{ path: string; content: string | Buffer; mode?: number }>
}

export type Verdict =
  | { status: 'unjudged' }
  | { status: 'unmeasured'; reason: string }
  | { status: 'passed' }
  | { status: 'failed'; command: string; exitCode: number; reason?: string }
  | { status: 'too_slow'; command: string }

const REPO = '/tmp/judge-work'
const BUNDLE = '/tmp/delivered.bundle'

// Build a tree from exact file entries. Even a literal Git pathspec can select a whole
// directory when a branch replaces a file with a directory. Keep Git paths byte-exact.
const overlay = String.raw`
const { execFileSync } = require('node:child_process')
const [reference, head, withheld] = process.argv.slice(1)
const env = { ...process.env, GIT_INDEX_FILE: '/tmp/judge-index' }
const git = (args, input) => execFileSync('git', args, { env, input, maxBuffer: 64 * 1024 * 1024 }).toString('latin1')
const diff = ['diff', '--no-renames', '-z']
const allowed = new Set(git([...diff, '--name-only', 'HEAD', reference]).split('\0'))
for (const path of JSON.parse(withheld)) allowed.delete(Buffer.from(path).toString('latin1'))

// With rename detection off, each raw record has one header and one path. Mode
// zero removes a file. Missing candidate additions leave the base untouched.
const changes = git([...diff, '--raw', '--no-abbrev', 'HEAD', head]).split('\0')
const entries = []
for (let i = 0; i < changes.length - 1; i += 2) {
  const path = changes[i + 1]
  if (!allowed.has(path)) continue
  const [, mode, , sha] = changes[i].split(' ')
  entries.push(mode + ' ' + sha + '\t' + path + '\0')
}
git(['read-tree', 'HEAD'])
git(['update-index', '-z', '--index-info'], Buffer.from(entries.join(''), 'latin1'))
const tree = git(['write-tree']).trim()
for (const path of git([...diff, '--name-only', 'HEAD', tree]).split('\0')) {
  if (path && !allowed.has(path)) throw new Error('Conflicting file and directory changes')
}
execFileSync('git', ['read-tree', '--reset', '-u', tree])
`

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
  const reference = c.original.mergedSha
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
  const withheld = quote(JSON.stringify(c.withheld.map(({ path }) => path)))
  await setup(
    backend,
    `${git} merge-base --is-ancestor HEAD ${head} && (cd ${REPO} && node -e ${quote(overlay)} ${reference} ${head} ${withheld})`,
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

// Only the exit status and timeout decide the verdict. Attach bounded diagnostics on failure.
function failure(
  command: string,
  result: Awaited<ReturnType<SandboxBackend['execute']>>,
): Verdict | undefined {
  if (result.timedOut) return { status: 'too_slow', command }
  if (result.exitCode === 0) return
  const reason = [result.stderr, result.stdout]
    .map((text) => text.trim().slice(0, 2000))
    .filter(Boolean)
    .join('\n')
  return { status: 'failed', command, exitCode: result.exitCode, ...(reason && { reason }) }
}

/** Judge a single delivered branch. Only the sandbox sees or runs its contents. */
export async function judgeCase(
  deps: { sandbox: IsolatedSandboxProvider; checkMs?: number },
  c: JudgeCase,
  bundle: Buffer,
): Promise<Verdict> {
  if (!c.checks.length) return { status: 'unjudged' }
  if (c.original.mergedSha === '0'.repeat(40))
    return { status: 'unmeasured', reason: 'The case has no reference merge (all-zero SHA).' }
  const sandbox = await createIsolatedSandbox(deps.sandbox, {
    owner: { owner: 'eval', caseId: c.id, runId: randomUUID() },
    timeoutMs: fitToSession(DEFAULT_TIMEOUTS, deps.sandbox.maxSessionMs).sandboxMs,
    egress: ['github.com', 'registry.npmjs.org', ...c.egress].map((domain) => ({ domain })),
  })
  try {
    const { backend } = sandbox
    await checkout(backend, c, bundle)
    await restore(backend, c.withheld)
    for (const { command } of c.checks) {
      const result = await backend.execute(`cd ${REPO} && ${command}`, {
        timeoutMs: deps.checkMs ?? DEFAULT_CHECK_MS,
      })
      const failed = failure(command, result)
      if (failed) return failed
    }
    return { status: 'passed' }
  } finally {
    await sandbox.stop()
  }
}
