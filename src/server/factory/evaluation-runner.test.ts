import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { watch, readFileSync, symlinkSync } from 'node:fs'
import { mkdirSync, realpathSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { vi, it, expect, afterEach, beforeEach } from 'vitest'
import { recordPass, RECEIPT_VERSION } from '../evals/check-receipt'
import { expectedEvaluation, evaluationResult, runCheck, evaluateCommit } from './evaluation-runner'

let folder: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'evaluation-test-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(folder, { recursive: true, force: true })
})
const sha = 'a'.repeat(40)
const fingerprint = 'b'.repeat(64)
const expected = { fingerprint, quickCases: 2, judgeCases: 1 }
const summary = { passed: 2, cases: 2, meanCostUsd: 1, passRate: 1, meanDurationMs: 1 }
const check = {
  sha,
  ran: true,
  ok: true,
  reasons: [],
  costNotes: ['cost rose'],
  recorded: true,
  recordedFingerprint: fingerprint,
  comparison: {
    ok: true,
    reasons: [] as string[],
    costNotes: ['cost rose'],
    now: summary,
    before: summary,
    regressions: [],
    improvements: [],
    unmeasured: [],
    pValue: 1,
  },
}
const record = () =>
  recordPass(folder, {
    version: RECEIPT_VERSION,
    commit: sha,
    completedAt: new Date().toISOString(),
    quickCases: 2,
    judgeCases: 1,
    fingerprint,
    comparison: check.comparison,
  })

it('requires a recorded pass for this commit or an accepted matching receipt', () => {
  expect(evaluationResult(check, sha, folder, 0, expected).passed).toBe(false)
  record()
  expect(evaluationResult(check, sha, folder, 0, expected)).toMatchObject({
    passed: true,
    receipt: fingerprint,
    costNotes: ['cost rose'],
  })
  expect(
    evaluationResult(
      {
        sha,
        ok: true,
        reasons: [],
        costNotes: check.costNotes,
        comparison: check.comparison,
        ran: false,
        accepted: fingerprint,
      },
      sha,
      folder,
      0,
      expected,
    ).passed,
  ).toBe(true)
  expect(evaluationResult({ ...check, recorded: false }, sha, folder, 0, expected).passed).toBe(
    false,
  )
  expect(evaluationResult(check, 'other', folder, 0, expected).passed).toBe(false)
  expect(evaluationResult(check, sha, folder, 1, expected).passed).toBe(false)
  expect(evaluationResult({}, sha, folder, 0, expected).passed).toBe(false)
})
it.each(['skipped a quick case', 'environment failed', 'readiness judge failed'])(
  'keeps the refusal and comparison when %s',
  (reason) => {
    expect(
      evaluationResult({ ...check, ok: false, reasons: [reason] }, sha, folder, 1, expected),
    ).toMatchObject({ passed: false, reasons: [reason], comparison: check.comparison })
  },
)
it('refuses an invalid commit before preparing a checkout', async () => {
  expect(await evaluateCommit('HEAD', new AbortController().signal)).toMatchObject({
    passed: false,
  })
})
it('runs the check in the checkout and stops the process group on timeout', async () => {
  const env = { PATH: folder }
  const script = join(folder, 'pnpm')
  writeFileSync(script, '#!/bin/sh\n[ "$1" = evals:check ] && [ "$PWD" = "' + folder + '" ]\n', {
    mode: 0o700,
  })
  const signal = new AbortController().signal
  expect(await runCheck(folder, env, signal)).toEqual({ exit: 0, timedOut: false })
  writeFileSync(script, '#!/bin/sh\n/bin/sleep 30\n')
  expect(await runCheck(folder, env, signal, 50)).toMatchObject({ timedOut: true })
})

it.each(['pass', 'startup failure', 'receipt removed', 'setup unavailable', 'setup changed'])(
  'prepares a private linked checkout and cleans up after the check (%s)',
  async (mode) => {
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY_PATH', 'app.pem')
    vi.stubEnv('FACTORY_SELF_DEPLOY_REMOTE', 'production')
    for (const dir of ['node_modules', '.state/knowledge'])
      mkdirSync(join(folder, dir), { recursive: true })
    for (const file of ['.env.local', 'app.pem']) writeFileSync(join(folder, file), '')
    let checkout = ''
    const git = vi.fn(async (_cwd: string, args: string[]) => {
      if (args[1] === 'add') {
        checkout = args[3]
        mkdirSync(checkout)
      }
      return args[1] === 'HEAD' ? sha : folder
    })
    const measured = check
    const command = vi.fn(async (cwd: string, env: NodeJS.ProcessEnv) => {
      if (mode === 'startup failure') throw new Error('private error')
      const receipts = join(folder, 'aifactory-evals', 'passes')
      recordPass(receipts, {
        version: RECEIPT_VERSION,
        commit: sha,
        completedAt: new Date().toISOString(),
        quickCases: 2,
        judgeCases: 1,
        fingerprint,
        comparison: measured.comparison,
      })
      writeFileSync(
        env.EVALS_RESULT_PATH!,
        JSON.stringify({
          sha,
          ran: false,
          accepted: fingerprint,
          ok: true,
          reasons: [],
          costNotes: measured.costNotes,
          comparison: measured.comparison,
        }),
      )
      return {
        exit: 0,
        timedOut: false,
        links: ['.env.local', 'node_modules', '.state/knowledge'].map((p) =>
          realpathSync(join(cwd, p)),
        ),
      }
    })
    const result = await evaluateCommit(
      sha,
      new AbortController().signal,
      folder,
      command,
      git,
      async () => {
        if (command.mock.calls.length) {
          if (mode === 'receipt removed')
            rmSync(join(folder, 'aifactory-evals'), { recursive: true })
          if (mode === 'setup unavailable') throw new Error('private error')
          if (mode === 'setup changed') return { ...expected, fingerprint: 'd'.repeat(64) }
        }
        return expected
      },
    )
    expect(result.passed).toBe(mode === 'pass')
    if (mode !== 'startup failure' && mode !== 'pass') {
      expect(result.comparison).toEqual(check.comparison)
      expect(result.reasons.join(' ')).toContain('pnpm evals:check')
    }
    expect(git.mock.calls[0][1].slice(-2)).toEqual(['production', sha])
    expect(git.mock.calls[1][1]).toEqual(['worktree', 'add', '--detach', checkout, sha])
    expect(command).toHaveBeenCalledWith(
      checkout,
      expect.objectContaining({ GITHUB_APP_PRIVATE_KEY_PATH: join(folder, 'app.pem') }),
      expect.any(AbortSignal),
      undefined,
      join(folder, '.state', 'evaluate-change.lock'),
    )
    expect(existsSync(checkout)).toBe(false)
    expect(git.mock.calls.at(-1)?.[1]).toEqual(['worktree', 'remove', '--force', checkout])
    expect(JSON.stringify(result)).not.toContain('private error')
  },
)

it('rejects unrelated receipts for measured and cached results', () => {
  record()
  const other = { ...expected, fingerprint: 'c'.repeat(64) }
  const cached = {
    sha,
    ok: true,
    ran: false,
    reasons: [],
    costNotes: check.costNotes,
    comparison: check.comparison,
    accepted: fingerprint,
  }
  for (const raw of [check, cached]) {
    expect(evaluationResult(raw, sha, folder, 0, expected).passed).toBe(true)
    expect(evaluationResult(raw, sha, folder, 0, other).passed).toBe(false)
    expect(evaluationResult(raw, sha, folder, 0, { ...expected, judgeCases: 2 }).passed).toBe(false)
  }
})
it.each([
  { regressions: ['bad'] },
  { unmeasured: ['missing'] },
  { improvements: ['extra'] },
  { now: { ...summary, passed: 1 } },
  { before: { ...summary, cases: 3 } },
  { ok: false },
  { reasons: ['refused'] },
  { pValue: -1 },
])('refuses a contradictory measured comparison %j', (over) => {
  record()
  expect(
    evaluationResult(
      { ...check, comparison: { ...check.comparison, ...over } },
      sha,
      folder,
      0,
      expected,
    ).passed,
  ).toBe(false)
})
it('a live orphan retains the host slot after its worker is killed', async () => {
  const script = join(folder, 'pnpm')
  const log = join(folder, 'log')
  writeFileSync(script, '#!/bin/sh\necho start >>log\n/bin/sleep 0.5\necho end >>log\n', {
    mode: 0o700,
  })
  writeFileSync(log, '')
  const watcher = watch(log)
  const started = once(watcher, 'change')
  const worker = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import {runCheck} from './src/server/factory/evaluation-runner.ts'
    await runCheck(process.env.TEST_ROOT,{PATH:process.env.TEST_ROOT},new AbortController().signal,5000)
  `,
    ],
    { env: { ...process.env, TEST_ROOT: folder }, stdio: 'inherit' },
  )
  try {
    await started
    const done = once(worker, 'exit')
    worker.kill('SIGKILL')
    await done
    await runCheck(folder, { PATH: folder }, new AbortController().signal, 5000)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['start', 'end', 'start', 'end'])
  } finally {
    watcher.close()
    worker.kill()
  }
}, 10000)

it('derives the expected receipt from the checked out files and the effective quick set', async () => {
  mkdirSync(join(folder, 'evals'))
  writeFileSync(
    join(folder, 'evals/cases.json'),
    JSON.stringify([{ repository: 'a/b', quick: true }, { repository: 'c/d' }]),
  )
  writeFileSync(join(folder, 'evals/baseline.json'), '{}')
  const read = vi.fn(async () => ({ model: 'a' }))
  const first = await expectedEvaluation(folder, read)
  expect(read).toHaveBeenCalledWith([{ repository: 'a/b', quick: true }])
  expect((await expectedEvaluation(folder, async () => ({ model: 'b' }))).fingerprint).not.toBe(
    first.fingerprint,
  )
  writeFileSync(join(folder, 'evals/baseline.json'), 'changed')
  expect((await expectedEvaluation(folder, read)).fingerprint).not.toBe(first.fingerprint)
})

it('uses the approved engine settings in a separate setup probe', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/test')
  for (const dir of ['evals', 'src/server/evals', 'src/server/factory'])
    mkdirSync(join(folder, dir), { recursive: true })
  for (const path of ['node_modules', 'src/server/db'])
    symlinkSync(join(process.cwd(), path), join(folder, path))
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}')
  writeFileSync(join(folder, '.env.local'), 'TEST_CHECKOUT_MODEL=approved')
  writeFileSync(join(folder, 'evals/cases.json'), '[{"repository":"a/b","quick":true}]')
  writeFileSync(join(folder, 'evals/baseline.json'), '{}')
  writeFileSync(
    join(folder, 'src/server/evals/suite.ts'),
    `
    import {model} from '../factory/engine-models'
    export async function currentSetup(quick) { return {[quick[0].repository]:model} }
  `,
  )
  const engine = join(folder, 'src/server/factory/engine-models.ts')
  writeFileSync(engine, 'export const model=process.env.TEST_CHECKOUT_MODEL')
  expect(await expectedEvaluation(folder)).toEqual(
    await expectedEvaluation(folder, async () => ({ 'a/b': 'approved' })),
  )
  writeFileSync(engine, 'export const model="changed"')
  expect(await expectedEvaluation(folder)).toEqual(
    await expectedEvaluation(folder, async () => ({ 'a/b': 'changed' })),
  )
})
