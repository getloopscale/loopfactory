import { z } from 'zod'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'
import { buildCommit } from '../factory/build-identity'
import { githubEgress } from '../factory/credential-renewal'
import {
  createIsolatedSandbox,
  type EgressRule,
  type IsolatedSandboxProvider,
} from '../factory/sandbox'
import {
  AGENT_CONFIGURATION,
  CHECK_IMPLEMENTATION,
  IMAGE_INPUTS,
  SECURITY_ROLE,
  type EvalCase,
} from './cases'
import type { caseSettings } from './check-inputs'
import { SUITE_TIMEOUT_MS } from './suite'

// Only these host-authored diagnostics may be shown in a handover.
export class EvaluationTimeout extends Error {}
export class DeliveryFailure extends Error {}
export class InvalidTranscript extends DeliveryFailure {
  constructor() {
    super('Invalid or incomplete transcript')
  }
}
const turns = z
  .array(
    z.strictObject({
      role: z.enum(['builder', 'reviewer', 'planner', 'security']),
      summary: z.string().trim().min(1),
    }),
  )
  .min(2)
  .max(1024)
function validateTranscript(bytes: Buffer, planner: boolean) {
  try {
    const log = turns.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    const roles = log.map((turn) => turn.role)
    const first = roles.indexOf('builder')
    const built = roles.lastIndexOf('builder')
    if (
      built < 0 ||
      !log.slice(built + 1).some((t) => t.role === 'reviewer') ||
      (planner && first === 0) ||
      roles.slice(0, first).some((role) => role !== 'planner') ||
      roles.slice(first).includes('planner')
    )
      throw new InvalidTranscript()
    return bytes
  } catch {
    throw new InvalidTranscript()
  }
}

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

// Bound both streams inside the sandbox, before the provider buffers them.
export async function silent(backend: SandboxBackend, cmd: string, timeoutMs: number) {
  return backend.execute('(' + cmd + ') >/dev/null 2>&1', { timeoutMs })
}

export async function command(
  backend: SandboxBackend,
  cmd: string,
  timeoutMs = 180000,
  limit = 256 * 1024,
) {
  const pipeline = '(' + cmd + ') 2>/dev/null | /usr/bin/head -c ' + (limit + 1)
  const result = await backend.execute(
    '/bin/bash -o pipefail -c ' + shellEscapePosix(pipeline) + ' 2>/dev/null',
    { timeoutMs },
  )
  if (result.timedOut || result.exitCode === 124)
    throw new EvaluationTimeout('Evaluation timed out')
  if (result.exitCode !== 0 || Buffer.byteLength(result.stdout) > limit)
    throw new Error('Evaluation step failed or output exceeded its limit')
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
  let result: T
  env.signal.addEventListener('abort', abort, { once: true })
  try {
    env.signal.throwIfAborted()
    if (!box.updateEgress) throw new Error('Cannot remove checkout access')
    result = await run(box.backend, box.updateEgress.bind(box))
  } finally {
    env.signal.removeEventListener('abort', abort)
    await stop()
  }
  env.signal.throwIfAborted()
  return result
}

class InvalidArtifact extends Error {}

function decoded(data: string) {
  const bytes = Buffer.from(data, 'base64')
  if (bytes.toString('base64') !== data) throw new InvalidArtifact('Incomplete transfer')
  return bytes
}

export async function download(b: SandboxBackend, path: string, limit: number) {
  const file = shellEscapePosix(path)
  const size = Number(
    await command(
      b,
      'test -f ' + file + ' && test ! -L ' + file + ' && /usr/bin/wc -c < ' + file,
      30000,
      32,
    ),
  )
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit)
    throw new InvalidArtifact('Invalid artifact size')
  const chunks: Buffer[] = []
  for (let offset = 0; offset < size;) {
    const count = Math.min(48 * 1024, limit - offset + 1)
    const chunk = decoded(
      await command(
        b,
        `/usr/bin/dd if=${file} iflag=skip_bytes,count_bytes skip=${offset} count=${count} status=none | /usr/bin/base64 -w0`,
        30000,
        4 * Math.ceil(count / 3),
      ),
    )
    if (chunk.length !== Math.min(count, size - offset))
      throw new InvalidArtifact('Artifact changed')
    chunks.push(chunk)
    offset += chunk.length
  }
  return Buffer.concat(chunks, size)
}

export const judgePaths = [
  ...CHECK_IMPLEMENTATION,
  ...IMAGE_INPUTS,
  SECURITY_ROLE,
  'evals/cases.json',
  'evals/baseline.json',
]

function tree(list: string) {
  const files = new Map<string, string>()
  for (const entry of list.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry)
    if (!match || files.has(match[2]) || files.size >= 512)
      throw new Error('Invalid configuration file')
    files.set(match[2], match[1])
  }
  return files
}

export function verifyJudge(
  deployed: Map<string, string>,
  integration: Map<string, string>,
  approved: Map<string, string>,
) {
  for (const path of judgePaths) {
    const oid = deployed.get(path)
    if (!oid || oid !== integration.get(path) || oid !== approved.get(path))
      throw new Error('Evaluation judge mismatch at ' + path)
  }
}

// Use the identity stamped at build time, even if the working tree has
// since advanced. The baseline and cases must be from that same build.
export function deployedJudge() {
  const commit = buildCommit()
  if (!commit) throw new Error('Unknown evaluation build')
  const deployed = tree(
    execFileSync('git', ['ls-tree', '-rz', commit, '--', ...judgePaths], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
    }),
  )
  const blobs = new Map<string, Buffer>()
  for (const path of judgePaths) {
    const bytes = Buffer.from(readFileSync(path))
    const oid = createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex')
    if (deployed.get(path) !== oid) throw new Error('Running judge differs from ' + path)
    blobs.set(path, bytes)
  }
  return { deployed, blobs }
}
type Judge = ReturnType<typeof deployedJudge> & { base: string }

async function configuration(b: SandboxBackend, repo: string, judge: Judge) {
  if (!/^[a-f0-9]{40}$/.test(judge.base)) throw new Error('Missing integration commit')
  const git = 'git -C /tmp/candidate '
  await command(
    b,
    git + 'fetch -q --no-tags --depth=1 https://github.com/' + repo + '.git ' + judge.base,
  )
  const list = async (ref: string, paths: string[]) =>
    tree(
      await command(b, git + 'ls-tree -rz ' + ref + ' -- ' + paths.map(shellEscapePosix).join(' ')),
    )
  const approved = await list('HEAD', [...AGENT_CONFIGURATION, ...judgePaths, 'src/server/agents'])
  verifyJudge(judge.deployed, await list(judge.base, judgePaths), approved)
  const blobs = new Map(judge.blobs)
  let remaining = 8 * 1024 * 1024
  for (const [path, oid] of approved) {
    if (blobs.has(path)) continue
    const data = await command(
      b,
      git + 'cat-file blob ' + oid + ' | /usr/bin/base64 -w0',
      30000,
      Math.min(remaining, 512 * 1024),
    )
    remaining -= data.length
    const bytes = decoded(data)
    if (
      createHash('sha1')
        .update('blob ' + bytes.length + '\0')
        .update(bytes)
        .digest('hex') !== oid
    )
      throw new Error('Invalid configuration bytes')
    blobs.set(path, bytes)
  }
  return blobs
}

export async function candidate(
  env: Environment,
  repo: string,
  sha: string,
  judge: Judge,
  cases: EvalCase[],
  settings: typeof caseSettings,
  receive: (c: EvalCase, deliver: () => Promise<Delivery>) => Promise<void>,
) {
  return isolated(env, 'candidate', async (b, restrict) => {
    await command(b, checkout(repo, sha, '/tmp/candidate'))
    const blobs = await configuration(b, repo, judge)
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
    const install = await silent(
      b,
      cwd + 'corepack enable && pnpm install --frozen-lockfile',
      600000,
    )
    if (install.timedOut || install.exitCode === 124)
      throw new EvaluationTimeout('Evaluation install timed out')
    if (install.exitCode !== 0) throw new Error('Evaluation install failed')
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
        const run = await silent(
          b,
          cwd + 'node --import tsx src/server/evals/candidate.ts ' + i,
          roles.timeouts.sandboxMs,
        )
        const readLog = async () =>
          validateTranscript(
            await download(b, prefix + '.log', 4 * 1024 * 1024),
            roles.selected.builder.resumable ||
              Boolean(
                roles.selected.planner &&
                roles.selected.planner.name !== roles.selected.builder.name,
              ),
          )
        if (run.timedOut || run.exitCode === 124) throw new EvaluationTimeout('Candidate timed out')
        if (run.exitCode !== 0) {
          // A refusal can leave a transcript but no bundle. Only report what
          // the host could validate, never candidate summaries or verdicts.
          const evidence = await readLog().then(
            () => 'transcript received',
            (error) =>
              error instanceof InvalidTranscript
                ? 'invalid or incomplete transcript'
                : 'transcript unavailable',
          )
          throw new DeliveryFailure('No approved delivery, ' + evidence)
        }
        const bundle = await download(b, prefix + '.bundle', 32 * 1024 * 1024).catch((error) => {
          if (error instanceof InvalidArtifact)
            throw new DeliveryFailure('Invalid delivery bundle: ' + error.message)
          throw error
        })
        const transcript = await readLog().catch((error) => {
          if (error instanceof EvaluationTimeout || error instanceof InvalidTranscript) throw error
          throw new DeliveryFailure('Missing or unreadable transcript')
        })
        return { bundle, transcript }
      })
    }
    return blobs
  })
}
