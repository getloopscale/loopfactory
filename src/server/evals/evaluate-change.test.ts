import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { FakeSandbox } from '../factory/fake-sandbox'
import type { EvalCase } from './cases'
import type { Baseline } from './compare'
import { judgeTrial } from './evaluate-change'

const c: EvalCase = JSON.parse(readFileSync('evals/cases.json', 'utf8'))[0]
const baseline: Baseline = {
  setup: {},
  commit: 'old',
  ranAt: 'then',
  results: [
    {
      id: c.id,
      passed: true,
      reason: 'passed',
      attempts: 1,
      reviewRounds: 1,
      durationMs: 1,
      costUsd: 1,
    },
  ],
}
const signal = new AbortController().signal
const access = { sandbox: new FakeSandbox(), login: 'login', github: 'read' }
const delivery = { sha: 'b'.repeat(40), bundle: Buffer.from('bundle') }

it('judges the delivery despite a forged result, receipt and approving reviewer', async () => {
  const run = async () => ({
    delivery,
    transcript: Buffer.from('approved'),
    result: { passed: true },
    receipt: { ok: true },
  })
  const judge = vi.fn(async () => ({
    status: 'failed' as const,
    reason: 'failed checks',
    failedTestIds: ['answer'],
  }))
  const result = await judgeTrial('owner/factory', 'sha', [c], baseline, access, signal, run, judge)
  expect(judge).toHaveBeenCalledWith(
    { sandbox: access.sandbox, signal, evaluationReadToken: access.github },
    c,
    delivery,
  )
  expect(result.comparison).toMatchObject({
    ok: false,
    regressions: [c.id],
    now: { cases: 1, passed: 0 },
  })
})

it('keeps unavailable and unverified deliveries out of the pass count', async () => {
  const run = vi
    .fn()
    .mockRejectedValueOnce(new Error('missing'))
    .mockResolvedValue({ delivery, transcript: Buffer.alloc(0) })
  const other = { ...c, id: 'second' }
  const result = await judgeTrial(
    'owner/factory',
    'sha',
    [c, other],
    { ...baseline, results: [...baseline.results, { ...baseline.results[0], id: other.id }] },
    access,
    signal,
    run,
    async () => ({ status: 'unverified', reason: 'untrusted report' }),
  )
  expect(result.comparison).toMatchObject({
    ok: false,
    unmeasured: [c.id, other.id],
    now: { passed: 0 },
  })
})

it('counts a failing reference test against an approved branch and removes repository access before checks', async () => {
  const sandbox = new FakeSandbox((command) => {
    if (command.includes('prepare.cjs'))
      return {
        stdout: JSON.stringify({
          head: delivery.sha,
          tests: ['answer.test.js'],
          scripts: { test: 'vitest run' },
        }),
      }
    if (command.includes('dd if=')) {
      const failed = command.includes('judge-candidate')
      const status = failed ? 'failed' : 'passed'
      const report = {
        success: !failed,
        numFailedTests: Number(failed),
        numFailedTestSuites: Number(failed),
        numTotalTests: 1,
        numPassedTests: Number(!failed),
        testResults: [
          {
            name: '/tmp/judge-work/answer.test.js',
            status,
            assertionResults: [{ title: 'answer', ancestorTitles: [], status }],
          },
        ],
      }
      return { stdout: Buffer.from(JSON.stringify(report)).toString('base64') + '.' }
    }
    if (command.startsWith('bwrap ') && command.includes('judge-candidate')) return { exitCode: 1 }
  })
  const example = {
    ...c,
    original: { ...c.original, mergedSha: 'c'.repeat(40) },
    checks: [{ name: 'test', command: 'npm test' }],
  }
  const judged = await judgeTrial(
    'o/r',
    'sha',
    [example],
    baseline,
    { ...access, sandbox },
    signal,
    async () => ({ delivery, transcript: Buffer.from('approved') }),
  )
  expect(judged.results[0].verdict).toMatchObject({ status: 'failed', exitCode: 1 })
  expect(judged.comparison.regressions).toEqual([c.id])
  expect(sandbox.ran[0].egress[0].headers).toBeDefined()
  expect(
    sandbox.ran.filter((r) => r.command.startsWith('bwrap ')).map((r) => r.egress[0].headers),
  ).toEqual([undefined, undefined])
}, 15000)

it('judges a failing bundle even when the runner exits nonzero after writing it', async () => {
  const sandbox = new FakeSandbox((command) => {
    if (command.includes('candidate-runner.ts')) return { exitCode: 1 }
    if (command.includes('dd if=')) {
      const text = command.includes('delivery.bundle')
        ? `# v2 git bundle\n${delivery.sha} HEAD\n\nPACK`
        : 'approved'
      return { stdout: Buffer.from(text).toString('base64') + '.' }
    }
  })
  const judge = vi.fn(async () => ({
    status: 'failed' as const,
    reason: 'reference failed',
    failedTestIds: ['answer'],
  }))
  const result = await judgeTrial(
    'owner/factory',
    'a'.repeat(40),
    [c],
    baseline,
    { ...access, sandbox },
    signal,
    undefined,
    judge,
  )
  expect(judge).toHaveBeenCalledOnce()
  expect(result.comparison.regressions).toEqual([c.id])
})

it('stops before paying for a judge if approval was withdrawn during the candidate run', async () => {
  const run = vi.fn(async () => ({ delivery, transcript: Buffer.alloc(0) }))
  const judge = vi.fn()
  const pending = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
  await expect(
    judgeTrial('owner/factory', 'sha', [c], baseline, access, signal, run, judge, pending),
  ).rejects.toThrow('superseded')
  expect(run).toHaveBeenCalledOnce()
  expect(judge).not.toHaveBeenCalled()
})
