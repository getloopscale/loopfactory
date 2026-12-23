import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

import { findPass, receiptsFolder } from '../evals/check-receipt'
import { SUITE_TIMEOUT_MS } from '../evals/suite'

import { redactSecrets } from './transcript'

const lines = z.array(z.string().max(4096).transform(redactSecrets)).max(128)
const summary = z.object({ cases: z.number(), passed: z.number(), meanCostUsd: z.number() })
const result = z.object({
  sha: z.string(),
  ran: z.boolean(),
  ok: z.boolean(),
  reasons: lines,
  costNotes: lines,
  recorded: z.boolean().optional(),
  accepted: z.string().optional(),
  recordedFingerprint: z.string().optional(),
  comparison: z
    .object({
      ok: z.boolean(),
      now: summary,
      before: summary,
      regressions: lines,
      improvements: lines,
      unmeasured: lines,
      pValue: z.number(),
    })
    .optional(),
})

export type Evaluation = {
  passed: boolean
  reasons: string[]
  costNotes: string[]
  comparison?: z.infer<typeof result>['comparison']
  receipt?: string
}

export const refused = (reason: string): Evaluation => ({
  passed: false,
  reasons: [reason],
  costNotes: [],
})

export function evaluationResult(
  raw: unknown,
  sha: string,
  folder: string,
  exit: number | null,
): Evaluation {
  const parsed = result.safeParse(raw)
  if (!parsed.success || parsed.data.sha !== sha)
    return refused('Missing or invalid evaluation result for the approved commit')
  const check = parsed.data
  const reasons = [...check.reasons]
  const print = check.ran ? check.recordedFingerprint : check.accepted
  const pass = print && /^[a-f0-9]{64}$/.test(print) ? findPass(folder, print) : undefined
  if (!check.ok || exit !== 0) {
    if (!reasons.length) reasons.push('The evaluation command failed')
  } else if (
    !pass ||
    (!check.ran && (check.recorded || check.comparison || check.recordedFingerprint)) ||
    (check.ran && (!check.recorded || pass.commit !== sha || !check.comparison?.ok))
  ) {
    reasons.push('The check did not produce a complete pass with a valid deploy receipt')
  }
  return {
    passed: reasons.length === 0,
    reasons,
    costNotes: check.costNotes,
    comparison: check.comparison,
    ...(pass ? { receipt: pass.fingerprint } : {}),
  }
}

const git = async (cwd: string, args: string[], signal?: AbortSignal) =>
  (
    await promisify(execFile)('git', args, {
      cwd,
      timeout: 120000,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  ).stdout.trim()

/** Kill the whole command group, including Vitest workers, before releasing the queue slot. */
export async function runCheck(
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  limit = SUITE_TIMEOUT_MS + 60_000,
) {
  signal.throwIfAborted()
  const child = spawn('pnpm', ['evals:check'], { cwd, env, detached: true, stdio: 'ignore' })
  let timedOut = false
  const stop = () => {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
  }
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, limit)
  signal.addEventListener('abort', stop, { once: true })
  try {
    const exit = await new Promise<number | null>((done, fail) => {
      child.once('error', fail)
      child.once('close', done)
    })
    return { exit, timedOut }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

/** A linked checkout shares the deployment's receipt directory. Use the installed host dependencies without running an install. */
export async function evaluateCommit(
  sha: string,
  signal: AbortSignal,
  root = process.cwd(),
  check = runCheck,
  executeGit = git,
): Promise<Evaluation> {
  if (!/^[a-f0-9]{40}$/.test(sha)) return refused('Invalid approved commit')
  const dir = await mkdtemp(join(tmpdir(), 'factory-evaluation-'))
  const cwd = join(dir, 'checkout')
  const output = join(dir, 'result.json')
  let step = 'fetch the approved commit'
  try {
    const remote = process.env.FACTORY_SELF_DEPLOY_REMOTE?.trim() || 'origin'
    await executeGit(
      root,
      ['fetch', '--no-tags', '--no-write-fetch-head', '--', remote, sha],
      signal,
    )
    step = 'prepare the approved checkout'
    await executeGit(root, ['worktree', 'add', '--detach', cwd, sha], signal)
    if ((await executeGit(cwd, ['rev-parse', 'HEAD'], signal)) !== sha)
      return refused('The checkout is not at the approved commit')
    const folder = receiptsFolder(
      cwd,
      await executeGit(cwd, ['rev-parse', '--git-common-dir'], signal),
    )
    step = 'prepare the host environment, dependencies and knowledge'
    const key = process.env.GITHUB_APP_PRIVATE_KEY_PATH
    if (!key) return refused('The App key path is missing')
    await access(resolve(root, key))
    await mkdir(join(cwd, '.state'))
    for (const path of ['.env.local', 'node_modules', '.state/knowledge']) {
      await access(join(root, path))
      await symlink(join(root, path), join(cwd, path))
    }
    step = 'start pnpm evals:check'
    const { exit, timedOut } = await check(
      cwd,
      {
        ...process.env,
        GITHUB_APP_PRIVATE_KEY_PATH: resolve(root, key),
        EVALS_RESULT_PATH: output,
      },
      signal,
    )
    if (timedOut) return refused('pnpm evals:check exceeded its time limit')
    if (signal.aborted) return refused('The evaluation was interrupted')
    step =
      exit === 0
        ? 'read the evaluation result'
        : 'complete pnpm evals:check before it produced a result'
    if ((await stat(output)).size > 256_000) return refused('The evaluation result was too large')
    return evaluationResult(JSON.parse(await readFile(output, 'utf8')), sha, folder, exit)
  } catch {
    // Never publish command output, credentials or host paths.
    return refused(`Could not ${step}`)
  } finally {
    await executeGit(root, ['worktree', 'remove', '--force', cwd]).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
}
