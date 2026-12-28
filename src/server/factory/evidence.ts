import type { SandboxBackend } from 'loopzero-agents/sandbox'

import { collectArtifacts, type CapturedArtifact } from './artifacts'
import { must } from './run-support'

export type CheckSpec = {
  name: string
  command: string
  /** Paths in the checkout the check writes files to (screenshots, traces) that are copied out after it runs. */
  artifacts?: string[]
}

export type CheckResult = {
  name: string
  command: string
  exitCode: number
  timedOut: boolean
  passed: boolean
  /** Combined stdout and stderr, kept in full for failed task evidence and as a tail otherwise. */
  output: string
  durationMs: number
  /** Files the check wrote at its declared paths, copied out of the sandbox for the commit. */
  artifacts?: CapturedArtifact[]
  /** What was declared and not copied, and why. */
  omitted?: string[]
}

/** What the gate reads from a stored row. */
export type EvidenceRow = { name: string; sha: string; passed: boolean }

export type Verdict = { open: true } | { open: false; reasons: string[] }

const OUTPUT_TAIL = 4_000

/**
 * How much of a check's output a proof keeps. A proof is read by a person on the Repositories page, who expects the
 * log from its first line; the sandbox lets a stream grow to megabytes, so a longer one keeps its start and its end.
 */
export const PROOF_OUTPUT_LIMIT = 200_000

/**
 * Output within `limit` characters, from its first line: a longer one keeps its start and its end, each cut at a
 * line boundary, with one line between them that says how much was left out.
 */
export function headAndTail(output: string, limit: number): string {
  if (output.length <= limit) return output
  const half = Math.floor(limit / 2)
  let head = output.slice(0, half)
  const headEnd = head.lastIndexOf('\n')
  if (headEnd > 0) head = head.slice(0, headEnd + 1)
  let tail = output.slice(-half)
  const tailStart = tail.indexOf('\n')
  if (tailStart >= 0 && tailStart < tail.length - 1) tail = tail.slice(tailStart + 1)
  const left = output.length - head.length - tail.length
  const sep = head.endsWith('\n') ? '' : '\n'
  return `${head}${sep}… ${left} characters not shown …\n${tail}`
}

/**
 * Output as Postgres can keep it. Text and jsonb refuse the NUL byte, which a tool may print (Vite names a virtual
 * module `\0@loopzero/route-manifest` in its warnings), and a refused insert of the evidence left the task in verify
 * with nothing recorded. The byte becomes U+2400, the sign for it, so the output still shows where it was.
 */
function storable(output: string): string {
  return output.replaceAll('\0', '\u2400')
}

/** The checks a task must pass when nothing says otherwise. */
export const DEFAULT_CHECKS: CheckSpec[] = [{ name: 'test', command: 'npm test' }]

/**
 * Runs each check in the repository, one after the other, and keeps every result whether it passed
 * or not. The factory runs the command and reads the exit code: nothing the agent said counts.
 */
export async function runChecks(
  backend: SandboxBackend,
  repoDir: string,
  checks: CheckSpec[],
  timeoutMs: number,
  {
    fullFailureOutput = false,
    outputLimit,
  }: {
    fullFailureOutput?: boolean
    /** Keep the output from its first line up to this many characters (start and end when longer), not its tail. */
    outputLimit?: number
  } = {},
): Promise<CheckResult[]> {
  const keep = { fullFailureOutput, outputLimit }
  const results: CheckResult[] = []
  for (const check of checks) {
    const first = await runCheck(backend, repoDir, check, timeoutMs, keep)
    results.push(first)
    // A test that fails under load passes when run again, and failing the task for it costs an attempt the
    // agent cannot use: its change did not cause it. Both runs stay in the evidence, and the gate reads the
    // last. A check that ran out of time is not run again, since that would double the wait.
    if (!first.passed && !first.timedOut) {
      results.push(await runCheck(backend, repoDir, check, timeoutMs, keep))
    }
  }
  return results
}

/** What the install before the builder's first pass did. */
export type PreparedInstall = {
  /** The install, as a check's result; nothing of it is stored as evidence. */
  result: CheckResult
  /** What it left changed in the checkout (`git status --porcelain`), which was put back. */
  restored: string[]
}

/**
 * The preparatory install a builder gets before its first pass: the check named `install`, run once in the
 * checkout and never again, with nothing stored as evidence. A repository with no such check runs nothing. An
 * install that cannot run is a failure, never a thrown error. What it changed that git tracks or does not ignore
 * (a rewritten lockfile, a generated file) is put back, so it never reaches the builder's commit; what git
 * ignores (the dependencies) stays, which is what the builder needs to run the tests.
 */
export async function prepareInstall(
  backend: SandboxBackend,
  repoDir: string,
  checks: CheckSpec[],
  timeoutMs: number,
): Promise<PreparedInstall | undefined> {
  const install = checks.find((c) => c.name === 'install')
  if (!install) return undefined
  const result = await runCheck(backend, repoDir, install, timeoutMs).catch(
    (error): CheckResult => ({
      name: install.name,
      command: install.command,
      exitCode: -1,
      timedOut: false,
      passed: false,
      output: String(error instanceof Error ? error.message : error).slice(-OUTPUT_TAIL),
      durationMs: 0,
    }),
  )
  return { result, restored: await restoreCheckout(backend, repoDir) }
}

/**
 * Puts the checkout back as HEAD has it: tracked files restored, and untracked files git does not ignore
 * removed (`clean` without `-x`). Answers what was put back.
 */
async function restoreCheckout(backend: SandboxBackend, repoDir: string): Promise<string[]> {
  const status = await must(backend, `git -C ${repoDir} status --porcelain`)
  const changed = status.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (changed.length === 0) return []
  await must(backend, `git -C ${repoDir} restore --staged --worktree :/`)
  await must(backend, `git -C ${repoDir} clean -fdq`)
  return changed
}

const INSTALL_TAIL_LINES = 15
const INSTALL_TAIL_CHARS = 1_200

/** What the `build` stage records of the install: whether it passed, its seconds, its last lines, what it put back. */
export function installDetail(prepared: PreparedInstall): {
  ok: boolean
  seconds: number
  tail: string
  restored?: string[]
} {
  const { result, restored } = prepared
  const tail = result.output
    .trimEnd()
    .split('\n')
    .slice(-INSTALL_TAIL_LINES)
    .join('\n')
    .slice(-INSTALL_TAIL_CHARS)
  return {
    ok: result.passed,
    seconds: Math.round(result.durationMs / 1_000),
    tail,
    ...(restored.length > 0 ? { restored } : {}),
  }
}

/** The install before the builder's first pass when it failed, which the builder's prompt is told. */
export function failedInstall(prepared: PreparedInstall | undefined): CheckResult | undefined {
  return prepared && !prepared.result.passed ? prepared.result : undefined
}

async function runCheck(
  backend: SandboxBackend,
  repoDir: string,
  check: CheckSpec,
  timeoutMs: number,
  {
    fullFailureOutput = false,
    outputLimit,
  }: { fullFailureOutput?: boolean; outputLimit?: number } = {},
): Promise<CheckResult> {
  const started = Date.now()
  const run = await backend.execute(`cd ${repoDir} && ${check.command}`, { timeoutMs })
  const durationMs = Date.now() - started
  const captured = check.artifacts?.length
    ? await collectArtifacts(backend, repoDir, check.artifacts)
    : undefined
  const passed = run.exitCode === 0 && !run.timedOut
  const output = `${run.stdout}${run.stderr}`
  return {
    name: check.name,
    command: check.command,
    exitCode: run.exitCode,
    timedOut: run.timedOut ?? false,
    passed,
    output: storable(
      fullFailureOutput && !passed
        ? output
        : outputLimit !== undefined
          ? headAndTail(output, outputLimit)
          : output.slice(-OUTPUT_TAIL),
    ),
    durationMs,
    ...(captured ? { artifacts: captured.artifacts, omitted: captured.omitted } : {}),
  }
}

/** The checks whose last run failed, one result each: what the builder has to fix. */
export function failingChecks(results: CheckResult[]): CheckResult[] {
  const last = new Map<string, CheckResult>()
  for (const result of results) last.set(result.name, result)
  return [...last.values()].filter((r) => !r.passed)
}

/**
 * Decides whether a pull request may open. It does only when every required check has a result for
 * the pushed commit and the latest of those passed. A result for any other SHA says nothing about
 * this one, and no required checks at all means nothing was verified.
 */
export function gate(input: {
  headSha: string
  required: string[]
  evidence: EvidenceRow[]
}): Verdict {
  if (input.required.length === 0) {
    return { open: false, reasons: ['no checks are required, so nothing was verified'] }
  }
  const reasons: string[] = []
  for (const name of input.required) {
    const latest = input.evidence.filter((e) => e.name === name && e.sha === input.headSha).at(-1)
    if (!latest) reasons.push(`no evidence for "${name}" at ${input.headSha.slice(0, 7)}`)
    else if (!latest.passed) reasons.push(`"${name}" failed at ${input.headSha.slice(0, 7)}`)
  }
  return reasons.length === 0 ? { open: true } : { open: false, reasons }
}
