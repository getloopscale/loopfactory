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

/** Judge a single delivered branch. Only the sandbox sees or runs its contents. */
export async function judgeCase(
  deps: { sandbox: IsolatedSandboxProvider; checkMs?: number },
  c: JudgeCase,
  bundle: Buffer,
): Promise<Verdict> {
  if (!c.checks.length) return { status: 'unjudged' }
  // Never carry a writable filesystem, a package cache or a running process across checks.
  let preparePnpm = false
  for (const { name, command } of c.checks) {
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
      const { timedOut, exitCode } = await backend.execute(`cd ${REPO} && ${command}`, {
        timeoutMs: deps.checkMs ?? DEFAULT_CHECK_MS,
      })
      if (timedOut) return { status: 'too_slow', command }
      if (exitCode !== 0) return { status: 'failed', command, exitCode }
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
