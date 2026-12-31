import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeSandbox } from '../factory/fake-sandbox'
import type { EvalCase } from './cases'
import type { TrialReceipt } from './check-receipt'
import type { Baseline, Comparison } from './compare'
import * as identity from '../factory/build-identity'
import {
  apartRefusal,
  evaluationPassed,
  judgeTrial,
  trustedInputs,
  unavailableCause,
} from './evaluate-change'
import type { Judgement } from './judge-case'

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
/** A change to agent configuration that holds no instruction or skill of the reviewer, security, merger or lens roles. */
const elsewhere = ['src/server/agents/prompts/scope.ts', 'src/server/agents/guide-board.ts']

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

it('counts a case with no reference merge apart without running it (#1949)', async () => {
  const planted = { ...c, id: 'planted', original: { ...c.original, mergedSha: '0'.repeat(40) } }
  const run = vi.fn(async () => ({ delivery, transcript: Buffer.alloc(0) }))
  const judge = vi.fn(async (): Promise<Judgement> => ({ status: 'passed', reason: 'every test passed' }))
  const withPlanted = {
    ...baseline,
    results: [...baseline.results, { ...baseline.results[0], id: planted.id }],
  }
  const judged = await judgeTrial('o/r', 'sha', [c, planted], withPlanted, access, signal, run, judge)
  expect(run).toHaveBeenCalledOnce()
  expect(judge).toHaveBeenCalledOnce()
  expect(judged.apart).toEqual([{ id: 'planted', reason: 'No reference merge for this case' }])
  expect(judged.results.map((r) => r.id)).toEqual([c.id])
  expect(judged.comparison).toMatchObject({ ok: true, unmeasured: [], now: { cases: 1, passed: 1 } })
  // The judged cases alone decide, under every condition of evaluationPassed.
  const receipt = { mode: 'trial', fingerprint: 'f', commit: 'sha', completedAt: 'now', baselineCommit: 'old', ...judged } as const
  expect(evaluationPassed(receipt, elsewhere)).toBe(true)
})

it('judges a case whose reference merge is malformed, never counting it apart (#1949)', async () => {
  const odd = { ...c, id: 'odd', original: { ...c.original, mergedSha: 'not-a-commit' } }
  const run = vi.fn(async () => ({ delivery, transcript: Buffer.alloc(0) }))
  const judge = vi.fn(async (): Promise<Judgement> => ({ status: 'unmeasured', reason: 'no reference' }))
  const judged = await judgeTrial('o/r', 'sha', [odd], baseline, access, signal, run, judge)
  expect(judged.apart).toBeUndefined()
  expect(judged.results).toEqual([{ id: 'odd', verdict: { status: 'unmeasured', reason: 'no reference' } }])
})

describe('evaluationPassed with cases counted apart (#1949)', () => {
  const receipt: TrialReceipt = {
    mode: 'trial',
    fingerprint: 'f',
    commit: 'sha',
    completedAt: 'now',
    baselineCommit: 'old',
    results: [{ id: 'c', verdict: { status: 'passed', reason: 'every test passed' } }],
    comparison: {
      ok: true,
      reasons: [],
      regressions: [],
      unmeasured: [],
      costNotes: [],
      now: { cases: 1, passed: 1 },
      before: { cases: 1, passed: 1 },
    } as unknown as Comparison,
    apart: [{ id: 'playground#9001', reason: 'No reference merge for this case' }],
  }

  it('passes on the judged cases alone for a change elsewhere', () => {
    // Which files the change touches decides: an unknown change is refused, a change elsewhere passes.
    expect(evaluationPassed(receipt)).toBe(false)
    expect(evaluationPassed(receipt, elsewhere)).toBe(true)
    expect(apartRefusal(receipt, elsewhere)).toBeUndefined()
  })

  it.each([
    'src/server/factory/review.ts',
    'src/server/factory/security-review.ts',
    'src/server/agents/prompts/merger.ts',
    'src/server/factory/lens-review.ts',
    'src/shared/personas.ts',
    // What the review roles run with, are shown or are given, besides their prompts.
    'src/server/factory/models.ts',
    'src/server/factory/engine-models.ts',
    'src/server/factory/harness.ts',
    'src/server/factory/harness-claude.ts',
    'src/server/factory/guards.ts',
    'src/server/factory/evidence.ts',
    'src/server/factory/agent-plugin.ts',
    'src/server/knowledge/prompt.ts',
    '.claude/skills/review/SKILL.md',
  ])('refuses a change to %s, naming why', (file) => {
    expect(evaluationPassed(receipt, [...elsewhere, file])).toBe(false)
    expect(apartRefusal(receipt, [...elsewhere, file])).toBe(
      `the change touches the instructions or skills of the reviewer, security, merger or lens roles (${file}), and playground#9001 counted apart could not show that they still catch a planted defect`,
    )
  })

  it.each([
    ['not a list', 'src/server/agents/prompts/scope.ts'],
    ['a list with a value that is not a path', ['src/server/agents/prompts/scope.ts', 7]],
    ['null', null],
  ])('refuses a draft whose configuration is %s, as a change not known', (_, configuration) => {
    expect(evaluationPassed(receipt, configuration)).toBe(false)
    expect(apartRefusal(receipt, configuration)).toMatch(/agent configuration is not known/)
  })

  it('passes a change to the reviewer instructions when no case is counted apart', () => {
    const judged = { ...receipt, apart: undefined }
    expect(evaluationPassed(judged, ['src/server/factory/review.ts'])).toBe(true)
  })

  it.each([
    ['a refusing comparison', { comparison: { ...receipt.comparison, ok: false, reasons: ['x'] } }],
    ['an unmeasured case', { comparison: { ...receipt.comparison, unmeasured: ['c'] } }],
    ['no judged case', { results: [], comparison: { ...receipt.comparison, now: { cases: 0, passed: 0 } } }],
    ['a result not passed', { results: [{ id: 'c', verdict: { status: 'unverified' as const, reason: 'x' } }] }],
    ['an error', { error: 'boom' }],
  ])('still refuses %s', (_, change) => {
    expect(evaluationPassed({ ...receipt, ...change } as TrialReceipt, elsewhere)).toBe(false)
  })
})

it.each([
  ['obtain', () => Promise.reject(new Error('Evaluation command failed: fetching the candidate and the case exited with 128')), async () => ({ status: 'passed' as const, reason: '' })],
  ['judge', async () => ({ delivery, transcript: Buffer.alloc(0) }), () => Promise.reject(new Error('sandbox quota exceeded'))],
])('names the error of a delivery it could not %s (#1949)', async (step, run, judge) => {
  const judged = await judgeTrial('o/r', 'sha', [c], baseline, access, signal, run, judge)
  expect(judged.results[0].verdict).toEqual({
    status: 'unmeasured',
    reason:
      step === 'obtain'
        ? 'Could not obtain the delivery: Evaluation command failed: fetching the candidate and the case exited with 128'
        : 'Could not judge the delivery: sandbox quota exceeded',
  })
})

it('counts a failing reference test against an approved branch and removes repository access before checks', async () => {
  const sandbox: FakeSandbox = new FakeSandbox((command) => {
    if (command.includes('prepare.cjs'))
      return {
        stdout: JSON.stringify({
          head: delivery.sha,
          tests: ['answer.test.js'],
          scripts: { test: 'vitest run' },
        }),
      }
    if (command.includes('dd if=')) {
      // The phases share a report directory: the candidate's reports come after its checkout.
      const failed = sandbox.ran.some((r) => r.command.includes('git checkout'))
      const status = failed ? 'failed' : 'passed'
      // The nonce the host put beside the report, as the trusted reporter copies it (#1755).
      const nonce = [...sandbox.backend.files].find(
        ([path]) => path.endsWith('.nonce') && command.includes(path.slice(0, -'.nonce'.length)),
      )?.[1]
      const report = {
        nonce,
        // No tripwire test of the judge's passed or went missing.
        tripped: [],
        unhandledErrors: 0,
        success: !failed,
        numFailedTests: Number(failed),
        numFailedTestSuites: Number(failed),
        numTotalTests: 1,
        numPassedTests: Number(!failed),
        testResults: [
          {
            // The trusted reporter names files relative to the checkout.
            name: 'answer.test.js',
            status,
            assertionResults: [{ title: 'answer', ancestorTitles: [], status }],
          },
        ],
      }
      return { stdout: Buffer.from(JSON.stringify(report)).toString('base64') + '.' }
    }
    // The candidate's check: the trusted Vitest, which runs outside any jail.
    if (command.includes(' --outputFile=') && command.includes('JUDGE_ROOT=/tmp/judge-candidate'))
      return { exitCode: 1 }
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
    sandbox.ran.filter((r) => r.command.includes(' --outputFile=')).map((r) => r.egress[0].headers),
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

describe('evaluationPassed', () => {
  const allPassed = { cases: 2, passed: 2, passRate: 1, meanCostUsd: 0, meanDurationMs: 0 }
  const receipt = (
    results: { id: string; verdict: Judgement }[] = [],
    comparison: Partial<Comparison> = {},
  ): TrialReceipt => ({
    mode: 'trial',
    fingerprint: 'fp',
    commit: 'a'.repeat(40),
    trustedCommit: 'b'.repeat(40),
    completedAt: 'now',
    baselineCommit: 'old',
    results,
    comparison: {
      ok: true,
      reasons: [],
      costNotes: [],
      regressions: [],
      improvements: [],
      unmeasured: [],
      pValue: 1,
      now: allPassed,
      before: allPassed,
      ...comparison,
    },
  })
  const failed: Judgement = { status: 'failed', reason: 'failed', failedTestIds: ['t'] }
  const none = { ...allPassed, passed: 0, passRate: 0 }

  it('passes only a comparison that refuses nothing and counts every case it measured as passed', () => {
    expect(evaluationPassed(receipt())).toBe(true)
  })

  // A failed verdict disproves a pass; one the candidate caused by breaking its tests is never a pass (#1482 review).
  it('refuses cases that failed, even when the baseline failed them too', () => {
    const results = [
      { id: 'a', verdict: failed },
      { id: 'b', verdict: failed },
    ]
    expect(evaluationPassed(receipt(results, { now: none, before: none }))).toBe(false)
    expect(evaluationPassed(receipt(results))).toBe(false)
  })

  it('refuses a comparison that counts any measured case as not passed', () => {
    expect(evaluationPassed(receipt([], { now: { ...allPassed, passed: 1 } }))).toBe(false)
    expect(evaluationPassed(receipt([], { now: none, before: none }))).toBe(false)
  })

  // Every unverified outcome after the delivery is uploaded is one the candidate can cause (#1482 review).
  it.each([
    'Could not apply the delivery',
    'Invalid candidate Vitest report',
    'Command timed out',
    "The candidate Vitest report does not carry the run's nonce",
    'The candidate exited with 1 where the reference exited with 0',
  ])('refuses a pass that leaves out a case judged unverified: %s', (reason) => {
    const left: Judgement = { status: 'unverified', reason }
    // Within the comparison's own tolerance, so only the pass rule can refuse it.
    expect(evaluationPassed(receipt([{ id: 'c', verdict: left }], { unmeasured: ['c'] }))).toBe(
      false,
    )
    // Nor one the comparison did not list as unmeasured: an unverified verdict never counts toward a pass.
    expect(evaluationPassed(receipt([{ id: 'c', verdict: left }]))).toBe(false)
  })

  it('refuses a refused comparison, an unmeasured case, an error or nothing measured', () => {
    expect(evaluationPassed(receipt([], { ok: false }))).toBe(false)
    const unmeasured: Judgement = { status: 'unmeasured', reason: 'Could not obtain' }
    expect(evaluationPassed(receipt([{ id: 'c', verdict: unmeasured }], { unmeasured: ['c'] }))).toBe(
      false,
    )
    expect(evaluationPassed({ error: 'Evaluation unavailable' })).toBe(false)
    expect(evaluationPassed({ ...receipt(), error: 'not written' })).toBe(false)
    const empty = { ...allPassed, cases: 0, passed: 0 }
    expect(evaluationPassed(receipt([], { now: empty, before: empty }))).toBe(false)
  })

  // The judge's `passed` is the only verdict judgeTrial counts as a pass (#1755).
  it('passes what judgeTrial measures when the judge attests every case passed', async () => {
    const run = async () => ({ delivery, transcript: Buffer.from(''), result: {}, receipt: {} })
    const pass: Judgement = { status: 'passed', reason: 'every reference test passed' }
    const judged = await judgeTrial('o/r', delivery.sha, [c], baseline, access, signal, run, async () => pass)
    expect(judged.comparison).toMatchObject({
      ok: true,
      unmeasured: [],
      regressions: [],
      now: { cases: 1, passed: 1 },
    })
    expect(evaluationPassed({ ...receipt(), ...judged })).toBe(true)
  })

  it('refuses a trial where one case passed and another was not attested', async () => {
    const run = async () => ({ delivery, transcript: Buffer.from(''), result: {}, receipt: {} })
    const other = { ...c, id: 'second' }
    const verdicts: Judgement[] = [
      { status: 'passed', reason: 'every reference test passed' },
      { status: 'unverified', reason: "The candidate Vitest report does not carry the run's nonce" },
    ]
    const judged = await judgeTrial(
      'o/r',
      delivery.sha,
      [c, other],
      { ...baseline, results: [...baseline.results, { ...baseline.results[0], id: other.id }] },
      access,
      signal,
      run,
      async () => verdicts.shift()!,
    )
    expect(judged.comparison.now).toMatchObject({ passed: 1 })
    expect(evaluationPassed({ ...receipt(), ...judged })).toBe(false)
  })

  // A judge that cannot attest a pass records every case it measured as not passed: it never integrates on its own.
  it('never passes what judgeTrial measures with a judge that cannot attest a pass', async () => {
    const run = async () => ({ delivery, transcript: Buffer.from(''), result: {}, receipt: {} })
    for (const verdict of [failed, { status: 'unverified' as const, reason: 'cannot prove' }]) {
      const judged = await judgeTrial('o/r', delivery.sha, [c], baseline, access, signal, run, async () => verdict)
      expect(evaluationPassed({ ...receipt(), ...judged })).toBe(false)
    }
  })
})

describe('trustedInputs (#1805)', () => {
  afterEach(() => vi.restoreAllMocks())
  const head = 'b'.repeat(40)
  const release = 'c'.repeat(40)
  const quick = { id: 'q', quick: true }
  const pinned = { commit: 'base', results: [{ id: 'q', passed: true }] }
  const releaseHead = 'd'.repeat(40)
  const github = (held: boolean, onRelease = false) => ({
    token: async () => 'host',
    api: {
      branchHead: vi.fn(async (_r: string, _t: string, branch: string) =>
        branch === 'stable' ? releaseHead : head,
      ),
      defaultBranch: vi.fn(async () => 'stable'),
      contains: vi.fn(async (_r: string, _t: string, of: string) => (of === head ? held : onRelease)),
      readFile: vi.fn(async (_r: string, _t: string, path: string, _ref: string) =>
        JSON.stringify(path === 'evals/cases.json' ? [quick, { id: 'slow' }] : pinned),
      ),
    },
  })
  const call = (g: ReturnType<typeof github>) => trustedInputs(g as never, 'o/r', 'work')

  it('reads the inputs at the head when the worker runs it', async () => {
    vi.spyOn(identity, 'buildCommit').mockReturnValue(head)
    const g = github(false)
    expect(await call(g)).toEqual({
      trustedCommit: head,
      integrationHead: head,
      quick: [quick],
      baseline: pinned,
    })
    expect(g.api.contains).not.toHaveBeenCalled()
  })

  it('reads the inputs at a worker build the integration branch holds', async () => {
    vi.spyOn(identity, 'buildCommit').mockReturnValue(release)
    const g = github(true)
    expect(await call(g)).toMatchObject({ trustedCommit: release, integrationHead: head })
    expect(g.api.contains).toHaveBeenCalledWith('o/r', 'host', head, release)
    for (const path of ['evals/cases.json', 'evals/baseline.json'])
      expect(g.api.readFile).toHaveBeenCalledWith('o/r', 'host', path, release)
  })

  it('reads the inputs at a release merge commit only the release branch holds', async () => {
    vi.spyOn(identity, 'buildCommit').mockReturnValue(release)
    const g = github(false, true)
    expect(await call(g)).toMatchObject({ trustedCommit: release, integrationHead: head })
    expect(g.api.defaultBranch).toHaveBeenCalledWith('o/r', 'host')
    expect(g.api.contains).toHaveBeenCalledWith('o/r', 'host', releaseHead, release)
    for (const path of ['evals/cases.json', 'evals/baseline.json'])
      expect(g.api.readFile).toHaveBeenCalledWith('o/r', 'host', path, release)
  })

  it('reads the release branch the owner named instead of the default branch', async () => {
    vi.spyOn(identity, 'buildCommit').mockReturnValue(release)
    const g = github(false, true)
    g.api.branchHead.mockImplementation(async (_r, _t, branch) => (branch === 'named' ? releaseHead : head))
    await trustedInputs(g as never, 'o/r', 'work', { releaseBranch: 'named' })
    expect(g.api.defaultBranch).not.toHaveBeenCalled()
    expect(g.api.branchHead).toHaveBeenCalledWith('o/r', 'host', 'named')
  })

  it.each([null, 'short', release])('refuses a worker build %s neither branch holds', async (build) => {
    vi.spyOn(identity, 'buildCommit').mockReturnValue(build)
    const g = github(false)
    await expect(call(g)).rejects.toThrow('Unverified integration build')
    expect(g.api.readFile).not.toHaveBeenCalled()
  })

})

describe('unavailableCause (#1805)', () => {
  it('redacts a credential and cuts a long cause', () => {
    const cause = unavailableCause(new Error(`Authorization: Bearer abc123secret\n${'x'.repeat(1000)}`))
    expect(cause).not.toContain('abc123secret')
    expect(cause).toContain('[redacted]')
    expect(Buffer.byteLength(cause)).toBeLessThanOrEqual(300)
    expect(unavailableCause('plain')).toBe('plain')
  })
})
