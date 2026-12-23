import { mkdirSync, realpathSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { vi, it, expect, afterEach, beforeEach } from 'vitest'
import { recordPass, RECEIPT_VERSION } from '../evals/check-receipt'
import { evaluationResult, runCheck, evaluateCommit } from './evaluation-runner'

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
const summary = { passed: 2, cases: 2, meanCostUsd: 1 }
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
  })

it('requires a recorded pass for this commit or an accepted matching receipt', () => {
  expect(evaluationResult(check, sha, folder, 0).passed).toBe(false)
  record()
  expect(evaluationResult(check, sha, folder, 0)).toMatchObject({
    passed: true,
    receipt: fingerprint,
    costNotes: ['cost rose'],
  })
  expect(
    evaluationResult(
      { sha, ok: true, reasons: [], costNotes: [], ran: false, accepted: fingerprint },
      sha,
      folder,
      0,
    ).passed,
  ).toBe(true)
  expect(evaluationResult({ ...check, recorded: false }, sha, folder, 0).passed).toBe(false)
  expect(evaluationResult(check, 'other', folder, 0).passed).toBe(false)
  expect(evaluationResult(check, sha, folder, 1).passed).toBe(false)
  expect(evaluationResult({}, sha, folder, 0).passed).toBe(false)
})
it.each(['skipped a quick case', 'environment failed', 'readiness judge failed'])(
  'keeps the refusal and comparison when %s',
  (reason) => {
    expect(
      evaluationResult({ ...check, ok: false, reasons: [reason] }, sha, folder, 1),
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

it.each([true, false])(
  'prepares a private linked checkout and cleans up after the check (started: %s)',
  async (started) => {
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
    const check = vi.fn(async (cwd: string, env: NodeJS.ProcessEnv) => {
      if (!started) throw new Error('private error')
      const receipts = join(folder, 'aifactory-evals', 'passes')
      recordPass(receipts, {
        version: RECEIPT_VERSION,
        commit: sha,
        completedAt: new Date().toISOString(),
        quickCases: 2,
        judgeCases: 1,
        fingerprint,
      })
      writeFileSync(
        env.EVALS_RESULT_PATH!,
        JSON.stringify({
          sha,
          ran: false,
          accepted: fingerprint,
          ok: true,
          reasons: [],
          costNotes: [],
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
    const result = await evaluateCommit(sha, new AbortController().signal, folder, check, git)
    expect(result.passed).toBe(started)
    expect(git.mock.calls[0][1].slice(-2)).toEqual(['production', sha])
    expect(git.mock.calls[1][1]).toEqual(['worktree', 'add', '--detach', checkout, sha])
    expect(check).toHaveBeenCalledWith(
      checkout,
      expect.objectContaining({ GITHUB_APP_PRIVATE_KEY_PATH: join(folder, 'app.pem') }),
      expect.any(AbortSignal),
    )
    expect(existsSync(checkout)).toBe(false)
    expect(git.mock.calls.at(-1)?.[1]).toEqual(['worktree', 'remove', '--force', checkout])
    expect(JSON.stringify(result)).not.toContain('private error')
  },
)
