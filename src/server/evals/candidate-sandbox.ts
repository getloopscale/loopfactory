import { randomUUID } from 'node:crypto'
import { shellEscapePosix } from 'loopzero-agents/sandbox'
import { githubEgress, dropGithubCredential } from '../factory/credential-renewal'
import { anthropicEgress } from '../factory/harness-claude'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import { sandboxProviderFromEnv } from '../factory/sandbox-provider'
import type { EvalCase } from './cases'
import { readBounded } from './judge-case'

export type EvaluationAccess = {
  sandbox: IsolatedSandboxProvider
  github: string
  login: string
}

export function evaluationAccess(env: NodeJS.ProcessEnv): EvaluationAccess {
  const {
    FACTORY_EVALUATION_E2B_API_KEY: key,
    FACTORY_EVALUATION_GITHUB_TOKEN: github,
    FACTORY_EVALUATION_CLAUDE_TOKEN: login,
  } = env
  if (!key || !github || !login) throw new Error('Missing evaluation credentials')
  return {
    sandbox: sandboxProviderFromEnv({
      FACTORY_SANDBOX: 'e2b',
      E2B_API_KEY: key,
      // Saved panel credentials normally take precedence over the environment.
      FACTORY_PROVIDER_KEYS_DIR: `.secrets/evaluation-${randomUUID()}`,
    }),
    github,
    login,
  }
}

function fetchCommit(repo: string, sha: string, dir: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(sha))
    throw new Error('Invalid evaluation checkout')
  return `git init -q ${dir} && git -C ${dir} remote add origin https://github.com/${repo}.git && git -C ${dir} fetch --no-tags origin ${sha}`
}

/** One fresh VM per case. Only fetches precede withdrawal of the read-only GitHub token. */
export async function runCandidate(
  access: EvaluationAccess,
  repository: string,
  sha: string,
  c: EvalCase,
  signal: AbortSignal,
) {
  if (!Number.isSafeInteger(c.issueNumber)) throw new Error('Invalid case number')
  const fetch = [
    fetchCommit(repository, sha, '/tmp/candidate'),
    fetchCommit(c.repository, c.baseSha, '/tmp/case'),
  ]
  const timeoutMs = Math.min(access.sandbox.maxSessionMs ?? Infinity, 90 * 60_000)
  const egress = [
    githubEgress(access.github),
    anthropicEgress({ kind: 'subscription', secret: access.login }),
    ...['registry.npmjs.org', ...c.egress].map((domain) => ({ domain })),
  ]
  const vm = await createIsolatedSandbox(
    access.sandbox,
    {
      owner: { owner: 'eval', caseId: c.id, runId: randomUUID() },
      timeoutMs,
      egress,
    },
    { signal },
  )
  let stopping: Promise<void> | undefined
  const stop = () =>
    (stopping ??= vm.stop().catch(() => console.warn('Could not stop evaluation sandbox')))
  const abort = () => void stop()
  signal.addEventListener('abort', abort, { once: true })
  try {
    const { backend } = vm
    // Each failure names its step, so the case's verdict says where the delivery was lost (#1949).
    const execute = async (step: string, command: string, limit: number) => {
      signal.throwIfAborted()
      const result = await backend.execute(`( ${command} ) >/dev/null 2>&1`, { timeoutMs: limit })
      if (result.timedOut) throw new Error(`Evaluation command failed: ${step} timed out`)
      if (result.exitCode !== 0)
        throw new Error(`Evaluation command failed: ${step} exited with ${result.exitCode}`)
    }
    await execute('fetching the candidate and the case', fetch.join(' && '), 180_000)
    await dropGithubCredential(vm, egress)
    await backend.uploadFile('/tmp/case.json', JSON.stringify(c))
    // Fetching a SHA alone leaves no origin/<branch> for checks such as changeset status.
    const baseRef = shellEscapePosix('refs/remotes/origin/' + c.integrationBranch)
    await execute(
      'checking out and installing the candidate',
      [
        `git -C /tmp/case update-ref ${baseRef} ${c.baseSha}`,
        `git -C /tmp/case checkout -B factory/${c.issueNumber} ${c.baseSha}`,
        'cd /tmp/candidate',
        `git checkout --detach ${sha}`,
        'pnpm install --frozen-lockfile',
      ].join(' && '),
      timeoutMs,
    )
    // Even a lost command stream or nonzero exit can leave a complete delivery.
    signal.throwIfAborted()
    await backend
      .execute(
        '( cd /tmp/candidate && pnpm exec tsx src/server/evals/candidate-runner.ts ) >/dev/null 2>&1',
        { timeoutMs },
      )
      .catch(() => undefined)
    signal.throwIfAborted()
    const bundle = await readBounded(
      backend,
      '/tmp/delivery.bundle',
      'Delivery bundle',
      64 << 20,
      60_000,
    )
    // A missing or malformed transcript cannot suppress judgement of a delivered branch.
    const transcript = await readBounded(
      backend,
      '/tmp/transcript.jsonl',
      'Transcript',
      2 << 20,
      30_000,
    ).catch(() => undefined)
    signal.throwIfAborted()
    // Only the advertised HEAD identifies the bundle. The judge verifies the named commit in a separate VM.
    const end = bundle?.indexOf('\n\n') ?? -1
    if (!bundle || end < 0)
      throw new Error('Incomplete evaluation delivery: the candidate left no readable bundle')
    const head = bundle.toString('latin1', 0, end).match(/^([a-f0-9]{40}) HEAD$/m)
    if (!head) throw new Error('Incomplete evaluation delivery: the bundle names no HEAD')
    return { delivery: { sha: head[1], bundle }, transcript }
  } finally {
    signal.removeEventListener('abort', abort)
    await stop()
  }
}
