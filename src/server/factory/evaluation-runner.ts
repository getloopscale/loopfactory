import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { z } from 'zod'

import { findPass, fingerprint, receiptsFolder } from '../evals/check-receipt'
import { blockedIssues, currentSetup, SUITE_TIMEOUT_MS } from '../evals/suite'

import { redactSecrets } from './transcript'

const lines = z.array(z.string().max(4096).transform(redactSecrets)).max(128)
const summary = z.object({
  cases: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  meanCostUsd: z.number().nonnegative(),
  meanDurationMs: z.number().nonnegative(),
  passRate: z.number().min(0).max(1),
})
const comparison = z.object({
  ok: z.boolean(),
  reasons: lines,
  costNotes: lines,
  now: summary,
  before: summary,
  regressions: lines,
  improvements: lines,
  unmeasured: lines,
  pValue: z.number().min(0).max(1),
})
const result = z.object({
  sha: z.string(),
  ran: z.boolean(),
  ok: z.boolean(),
  reasons: lines,
  costNotes: lines,
  recorded: z.boolean().optional(),
  accepted: z.string().optional(),
  recordedFingerprint: z.string().optional(),
  comparison: comparison.optional(),
  notRecorded: z.string().optional(),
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

type Expected = { fingerprint: string; quickCases: number; judgeCases: number }

/** Compute the gate inputs in the worker, independently of what the candidate process reports. */
export async function expectedEvaluation(root: string, setup = currentSetup): Promise<Expected> {
  const cases = await readFile(join(root, 'evals/cases.json'), 'utf8')
  const baseline = await readFile(join(root, 'evals/baseline.json'), 'utf8')
  const quick = z
    .array(z.object({ repository: z.string(), quick: z.boolean().optional() }))
    .parse(JSON.parse(cases))
    .filter((c) => c.quick)
  return {
    fingerprint: fingerprint({ root, cases, baseline, setup: await setup(quick) }),
    quickCases: quick.length,
    judgeCases: blockedIssues.length,
  }
}

function completeComparison(c: z.infer<typeof comparison>, expected: Expected) {
  return (
    c.ok &&
    !c.reasons.length &&
    !c.regressions.length &&
    !c.unmeasured.length &&
    !c.improvements.length &&
    c.pValue === 1 &&
    [c.before, c.now].every(
      (s) => s.cases === expected.quickCases && s.passed === s.cases && s.passRate === 1,
    )
  )
}

export function evaluationResult(
  raw: unknown,
  sha: string,
  folder: string,
  exit: number | null,
  expected: Expected,
): Evaluation {
  const parsed = result.safeParse(raw)
  if (!parsed.success || parsed.data.sha !== sha)
    return refused('Missing or invalid evaluation result for the approved commit')
  const check = parsed.data
  const reasons = [...check.reasons]
  const print = check.ran ? check.recordedFingerprint : check.accepted
  const pass =
    print === expected.fingerprint && /^[a-f0-9]{64}$/.test(print)
      ? findPass(folder, expected.fingerprint)
      : undefined
  const saved = comparison.safeParse(pass?.comparison)
  if (!check.ok || exit !== 0) {
    if (!reasons.length) reasons.push('The evaluation command failed')
  } else if (
    !pass ||
    pass.quickCases !== expected.quickCases ||
    pass.judgeCases !== expected.judgeCases ||
    !saved.success ||
    !completeComparison(saved.data, expected) ||
    check.notRecorded !== undefined ||
    !isDeepStrictEqual(check.comparison, saved.data) ||
    !isDeepStrictEqual(check.costNotes, saved.data.costNotes) ||
    (check.ran
      ? !check.recorded || pass.commit !== sha || check.accepted !== undefined
      : check.recorded !== undefined || check.recordedFingerprint !== undefined)
  ) {
    reasons.push(
      'The comparison or receipt did not match the complete evaluation of this checkout. Run pnpm evals:check again.',
    )
  }
  return {
    passed: reasons.length === 0,
    reasons,
    costNotes: check.costNotes,
    comparison: check.comparison,
    ...(pass && !reasons.length ? { receipt: pass.fingerprint } : {}),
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

const hostSlot = (root: string) => join(root, '.state', 'evaluate-change.lock')

/** A replacement worker waits for an orphan before acknowledging the old job's queue slot. */
export async function waitForEvaluation(root = process.cwd(), signal?: AbortSignal) {
  await promisify(execFile)('/usr/bin/flock', [hostSlot(root), '/usr/bin/true'], { signal })
}

/** The child owns the OS lock and deadline even if its worker is killed. timeout leads the process group. */
export async function runCheck(
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  limit = SUITE_TIMEOUT_MS + 60_000,
  lock = join(cwd, 'evaluate-change.lock'),
) {
  signal.throwIfAborted()
  const child = spawn(
    '/usr/bin/flock',
    [
      '--no-fork',
      lock,
      '/usr/bin/timeout',
      '--signal=KILL',
      String(limit / 1000),
      'pnpm',
      'evals:check',
    ],
    { cwd, env, detached: true, stdio: 'ignore' },
  )
  const stop = () => {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await new Promise<{ exit: number | null; timedOut: boolean }>((done, fail) => {
      child.once('error', fail)
      child.once('close', (exit, killed) =>
        done({ exit, timedOut: killed === 'SIGKILL' || exit === 124 }),
      )
    })
  } finally {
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
  inputs = expectedEvaluation,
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
    step = 'establish the evaluation inputs'
    const expected = await inputs(cwd)
    step = 'start pnpm evals:check'
    const { exit, timedOut } = await check(
      cwd,
      {
        ...process.env,
        GITHUB_APP_PRIVATE_KEY_PATH: resolve(root, key),
        EVALS_RESULT_PATH: output,
      },
      signal,
      undefined,
      hostSlot(root),
    )
    if (timedOut) return refused('pnpm evals:check exceeded its time limit')
    if (signal.aborted) return refused('The evaluation was interrupted')
    step =
      exit === 0
        ? 'read the evaluation result'
        : 'complete pnpm evals:check before it produced a result'
    if ((await stat(output)).size > 256_000) return refused('The evaluation result was too large')
    const checked = evaluationResult(
      JSON.parse(await readFile(output, 'utf8')),
      sha,
      folder,
      exit,
      expected,
    )
    if (
      checked.passed &&
      (!isDeepStrictEqual(expected, await inputs(cwd)) ||
        (await executeGit(cwd, ['rev-parse', 'HEAD'], signal)) !== sha)
    ) {
      return {
        ...checked,
        passed: false,
        reasons: [
          'The checkout or effective setup changed during evaluation. Run pnpm evals:check again.',
        ],
      }
    }
    return checked
  } catch {
    // Never publish command output, credentials or host paths.
    return refused(`Could not ${step}`)
  } finally {
    await executeGit(root, ['worktree', 'remove', '--force', cwd]).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
}
