import { randomUUID } from 'node:crypto'
import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import { githubEgress } from '../factory/credential-renewal'
import {
  createIsolatedSandbox,
  type EgressRule,
  type IsolatedSandboxProvider,
} from '../factory/sandbox'
import { AGENT_CONFIGURATION, CHECK_IMPLEMENTATION, type EvalCase } from './cases'
import type { caseSettings } from './check-inputs'
import { SUITE_TIMEOUT_MS } from './suite'

export type Delivery = { bundle: Buffer; transcript: Buffer }
export type Environment = {
  provider: IsolatedSandboxProvider
  github: EgressRule
  agents: EgressRule[]
  signal: AbortSignal
}

export function credentials(env: NodeJS.ProcessEnv) {
  const required = (key: string) => {
    const secret = env['EVALUATION_' + key]
    if (!secret || secret === env[key])
      throw new Error('A separate evaluation credential is required for ' + key)
    return secret
  }
  const key = required('E2B_API_KEY')
  const github = githubEgress(required('GITHUB_TOKEN'))
  const agents: EgressRule[] = [{ domain: 'api.e2b.dev', headers: { 'X-API-Key': key } }]
  for (const [name, domain] of [
    ['OPENAI_API_KEY', 'api.openai.com'],
    ['ANTHROPIC_API_KEY', 'api.anthropic.com'],
    ['OPENROUTER_API_KEY', 'openrouter.ai'],
  ]) {
    if (!env['EVALUATION_' + name]) continue
    const secret = required(name)
    agents.push({
      domain,
      headers:
        domain === 'api.anthropic.com'
          ? { 'x-api-key': secret }
          : { authorization: 'Bearer ' + secret },
    })
  }
  if (agents.length === 1) throw new Error('Missing evaluation agent login')
  return { key, github, agents }
}

export async function command(backend: SandboxBackend, cmd: string, timeoutMs = 180000) {
  const result = await backend.execute(cmd, { timeoutMs })
  if (result.exitCode !== 0 || result.timedOut)
    throw new Error(result.timedOut ? 'Evaluation timed out' : 'Evaluation step failed')
  return result.stdout
}

export function checkout(repo: string, sha: string, dir: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(sha))
    throw new Error('Invalid evaluation ref')
  return `git init -q ${dir} && git -C ${dir} fetch -q --depth=1 --no-tags https://github.com/${repo}.git ${sha} && git -C ${dir} checkout -q --detach ${sha} && test "$(git -C ${dir} rev-parse HEAD)" = ${sha}`
}

export async function isolated<T>(
  env: Environment,
  id: string,
  run: (backend: SandboxBackend, restrict: (rules: EgressRule[]) => Promise<void>) => Promise<T>,
) {
  env.signal.throwIfAborted()
  const box = await createIsolatedSandbox(
    env.provider,
    {
      owner: { owner: 'eval', caseId: id, runId: randomUUID() },
      egress: [env.github],
      timeoutMs: Math.min(env.provider.maxSessionMs ?? SUITE_TIMEOUT_MS, SUITE_TIMEOUT_MS),
    },
    { signal: env.signal },
  )
  let stopping: Promise<void> | undefined
  const stop = () => (stopping ??= box.stop())
  const abort = () => {
    void stop().catch(() => {})
  }
  env.signal.addEventListener('abort', abort, { once: true })
  try {
    env.signal.throwIfAborted()
    if (!box.updateEgress) throw new Error('Cannot remove checkout access')
    return await run(box.backend, box.updateEgress.bind(box))
  } finally {
    env.signal.removeEventListener('abort', abort)
    await stop()
  }
}

async function download(b: SandboxBackend, path: string, limit: number) {
  const size = Number(
    await command(b, 'test -f ' + path + ' && test ! -L ' + path + ' && wc -c < ' + path),
  )
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit)
    throw new Error('Invalid artifact size')
  const data = await (
    b as SandboxBackend & { downloadFile(path: string): Promise<Buffer> }
  ).downloadFile(path)
  if (data.length !== size) throw new Error('Artifact changed')
  return data
}

// Before install or any candidate process, read only git objects at the pinned commit.
async function configuration(b: SandboxBackend) {
  const paths = [...AGENT_CONFIGURATION, ...CHECK_IMPLEMENTATION, 'src/server/agents']
  const list = await command(
    b,
    'git -C /tmp/candidate ls-tree -rz HEAD -- ' + paths.map(shellEscapePosix).join(' '),
  )
  const blobs = new Map<string, Buffer>()
  for (const entry of list.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry)
    if (!match) throw new Error('Invalid configuration file')
    const data = await command(
      b,
      `git -C /tmp/candidate cat-file blob ${match[1]} > /tmp/config-blob && base64 -w0 /tmp/config-blob`,
    )
    const bytes = Buffer.from(data, 'base64')
    if (bytes.toString('base64') !== data.trim()) throw new Error('Incomplete configuration blob')
    blobs.set(match[2], bytes)
  }
  if (!blobs.has('src/server/evals/cases.ts')) throw new Error('Configuration unavailable')
  return blobs
}

export async function candidate(
  env: Environment,
  repo: string,
  sha: string,
  cases: EvalCase[],
  settings: typeof caseSettings,
  receive: (c: EvalCase, deliver: () => Promise<Delivery>) => Promise<void>,
) {
  return isolated(env, 'candidate', async (b, restrict) => {
    await command(b, checkout(repo, sha, '/tmp/candidate'))
    const blobs = await configuration(b)
    for (const [i, c] of cases.entries()) {
      const dir = '/tmp/base-' + i
      const ref = shellEscapePosix('refs/remotes/origin/' + c.integrationBranch)
      const branch = shellEscapePosix('factory/' + c.issueNumber)
      await command(
        b,
        checkout(c.repository, c.baseSha, dir) +
          ` && git -C ${dir} update-ref ${ref} HEAD && git -C ${dir} checkout -q -B ${branch}`,
      )
    }
    const registries = new Set(['registry.npmjs.org', ...cases.flatMap((c) => c.egress)])
    // Checkout access must end before even a package install can run candidate code.
    registries.delete('github.com')
    await restrict([...env.agents, ...[...registries].map((domain) => ({ domain }))])
    const cwd = 'cd /tmp/candidate && '
    await command(b, cwd + 'corepack enable && pnpm install --frozen-lockfile', 600000)
    for (const [i, c] of cases.entries()) {
      env.signal.throwIfAborted()
      const prefix = '/tmp/delivery-' + i
      const roles = await settings(c)
      await b.uploadFile(
        prefix + '.json',
        JSON.stringify({
          c: { ...c, original: { ...c.original, mergedSha: '' } },
          roles,
        }),
      )
      await receive(c, async () => {
        await command(
          b,
          cwd + 'node --import tsx src/server/evals/candidate.ts ' + i,
          roles.timeouts.sandboxMs,
        )
        return {
          bundle: await download(b, prefix + '.bundle', 32 * 1024 * 1024),
          transcript: await download(b, prefix + '.log', 4 * 1024 * 1024),
        }
      })
    }
    return blobs
  })
}
