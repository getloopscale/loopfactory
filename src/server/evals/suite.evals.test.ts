// The evaluation suite against real agents, a real sandbox and the factory's own database. It costs
// money and runs only through `npm run evals`, `npm run evals:cases` or `npm run evals:check`, never with the
// unit or integration tests.
//
//   EVALS_MODE      cases | run | check (default run)
//   EVALS_SET       quick | all (run; default quick)
//   EVALS_CASES     comma-separated case ids, instead of a set
//   EVALS_BUDGET_USD    no case starts once this is spent (default 15)
//   EVALS_CONCURRENCY   cases at a time (check: the quick set, bounded by the free sandbox slots; run: 2)
//   EVALS_START_MARGIN_MIN  no case starts when less than this is left of the 4 hour test time (default: the longest sandbox limit + 10)
//   EVALS_BASELINE=1    write the run as evals/baseline.json
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { getDb, readDatabaseUrl } from '../db'
import { readLeaseUrl, storageFromUrl } from '../db/config'
import { integrationBranch } from '../factory/branches'
import { githubAppFromEnv } from '../factory/deps'
import type { SlotSource } from '../factory/sandbox-slot'
import { loadRepoConfig } from '../factory/repo-config'
import { fetchIssue } from '../github/issues'

import {
  findPass,
  fingerprint,
  receiptsFolder,
  recordPass,
} from './check-receipt'
import { currentSetup, evalDeps, blockedIssues, answersBlocked } from './check-inputs'
import { markQuick, selectCandidates, type EvalCase } from './cases'
import { compareWithBaseline, failedForEnvironment, summarize, type Baseline } from './compare'
import { deliveredCandidates, toCase } from './extract'
import { candidate, measured, evaluationInputs, type EvaluationInputs } from './configuration-check'
import type { Instructions } from '../../shared/repository-configuration'
import { runCase } from './run-case'
import {
  E2B_USD_PER_MS,
  SUITE_TIMEOUT_MS,
  baselineResultsFor,
  checkConcurrency,
  checkWithRecord,
  fromTestStart,
  parseConcurrency,
  parseMarginMinutes,
  runSuiteFromTestStart,
  spentOn,
  startMarginFor,
  writeJson,
  writeRunOutcome,
} from './suite'

const CASES = 'evals/cases.json'
const BASELINE = 'evals/baseline.json'
const env = process.env
const mode = env.EVALS_MODE ?? 'run'
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

beforeAll(() => getStorageManager().configure(storageFromUrl(readDatabaseUrl(), readLeaseUrl())))
afterAll(() => getStorageManager().dispose())

/** The time before the deadline when no case may start: the longest limit a case of these repositories has. */
async function startMargin(cases: EvalCase[], inputs: EvaluationInputs): Promise<number> {
  const limits: number[] = []
  for (const repository of new Set(cases.map((c) => c.repository)))
    limits.push((await evalDeps(inputs, repository, [])).timeouts.sandboxMs)
  return startMarginFor(limits)
}

/** The sandbox slots free now, or undefined when the provider cannot say (the check then starts one worker). */
async function freeSandboxSlots(cases: EvalCase[], inputs: EvaluationInputs): Promise<number | undefined> {
  if (cases.length === 0) return undefined
  try {
    const { sandbox } = await evalDeps(inputs, cases[0].repository, cases[0].labels)
    const provider = sandbox as Partial<SlotSource> | undefined
    if (!provider?.listSandboxes || !provider.maxSandboxes) {
      console.warn('evals: the sandbox provider cannot say its free slots; the check runs one case at a time')
      return undefined
    }
    return provider.maxSandboxes - (await provider.listSandboxes()).length
  } catch (error) {
    console.warn(`evals: could not read the free sandbox slots (${String(error)}); running one case at a time`)
    return undefined
  }
}

async function runCases(
  cases: EvalCase[],
  testStartedAt: number,
  pinned?: EvaluationInputs,
  instructions?: Instructions,
) {
  const inputs = pinned ?? (await evaluationInputs(getDb(), cases))
  const prepared = new Map(
    await Promise.all(
      cases.map(async (c) => [c.id, await evalDeps(inputs, c.repository, c.labels)] as const),
    ),
  )
  const concurrency =
    mode === 'check'
      ? checkConcurrency({
          override: env.EVALS_CONCURRENCY,
          cases: cases.length,
          freeSlots: await freeSandboxSlots(cases, inputs),
        })
      : parseConcurrency(env.EVALS_CONCURRENCY ?? '2')
  // A bad value fails the run at once; only the read of the repositories' limits can be cut short.
  const margin =
    env.EVALS_START_MARGIN_MIN !== undefined
      ? parseMarginMinutes(env.EVALS_START_MARGIN_MIN)
      : () => startMargin(cases, inputs)
  const startedAt = Date.now()
  // Each finished case is written as it ends, so a run that is cut off (a sandbox that hangs past the margin, the
  // test's own timeout) still leaves what finished, though the final record below is never written.
  mkdirSync('.evals', { recursive: true })
  const partial = `.evals/run-${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.partial.jsonl`
  // What the run selected, so the cases left can be told even if the run is cut off.
  const selectedPath = partial.replace('.partial.jsonl', '.selected.json')
  const run = {
    startedAt: new Date(startedAt).toISOString(),
    baseline: env.EVALS_BASELINE === '1',
    selected: cases.map((c) => c.id),
  }
  writeRunOutcome(selectedPath, run, { results: [], skipped: [] })
  const byId = new Map(cases.map((c) => [c.id, c]))
  const ran = await runSuiteFromTestStart(
    testStartedAt,
    cases.map((c) => c.id),
    async (id, signal) => {
      const c = byId.get(id)!
      const result = await runCase(
        { ...prepared.get(id)!, instructions },
        c,
        signal,
      )
      appendFileSync(partial, `${JSON.stringify(result)}\n`)
      console.log(
        JSON.stringify({ event: 'eval_case', ...result, environment: failedForEnvironment(result) }),
      )
      return result
    },
    {
      budgetUsd: Number(env.EVALS_BUDGET_USD ?? 15),
      concurrency,
      sandboxUsdPerMs: E2B_USD_PER_MS,
      // Counted from the test's start, setup included, as vitest counts its timeout; a case that hangs is
      // abandoned a little before it.
      startMarginMs: margin,
    },
  )
  // Before anything that can block: what finished, what was left, and the baseline's refusal.
  const outcome = writeRunOutcome(selectedPath, run, ran)
  if (outcome.baselineRefused)
    console.log(JSON.stringify({ event: 'eval_baseline_refused', skipped: ran.skipped }))
  const record = {
    commit: git('rev-parse', 'HEAD'),
    ranAt: new Date().toISOString(),
    setup: await currentSetup(cases, inputs),
    spentUsd: spentOn(ran.results, E2B_USD_PER_MS),
    summary: summarize(ran.results),
    skipped: ran.skipped,
    results: ran.results,
  }
  mkdirSync('.evals', { recursive: true })
  writeJson(`.evals/run-${record.ranAt.replace(/[:.]/g, '-')}.json`, record)
  console.log(JSON.stringify({ event: 'eval_run', ...record, results: undefined }))
  return record
}

function chosenCases(): EvalCase[] {
  const all = readJson<EvalCase[]>(CASES)
  if (env.EVALS_CASES) {
    const ids = env.EVALS_CASES.split(',').map((s) => s.trim())
    return all.filter((c) => ids.includes(c.id))
  }
  return env.EVALS_SET === 'all' ? all : all.filter((c) => c.quick)
}

describe.runIf(mode === 'cases')('the cases', () => {
  it('are written from the tasks the factory delivered', async () => {
    const app = githubAppFromEnv(env)
    const chosen = selectCandidates(await deliveredCandidates(getDb()), {
      count: Number(env.EVALS_COUNT ?? 30),
      maxDurationMs: 35 * 60_000,
    })
    const cases: EvalCase[] = []
    for (const candidate of chosen) {
      const { token } = await app.installationToken(candidate.repository)
      cases.push(
        await toCase(candidate, {
          issue: (repo, n) => fetchIssue(repo, n, token),
          parentOf: async (repo, sha) => {
            const answer = await fetch(`https://api.github.com/repos/${repo}/commits/${sha}`, {
              headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
            })
            if (!answer.ok)
              throw new Error(`GitHub answered ${answer.status} reading ${repo}@${sha}`)
            return ((await answer.json()) as { parents: { sha: string }[] }).parents[0].sha
          },
          config: async (repo) => {
            const config = await loadRepoConfig(getDb(), repo)
            return { integrationBranch: integrationBranch(config), egress: config.egress, fixes: config.fixes, integrationChecks: config.integrationChecks, riskPatterns: config.riskPatterns }
          },
        }),
      )
    }
    writeJson(CASES, markQuick(cases, Number(env.EVALS_QUICK ?? 5), baselineResultsFor(BASELINE)))
    expect(cases.length).toBeGreaterThan(0)
  })
})

describe.runIf(mode === 'run')('a run of the suite', () => {
  it('runs the chosen cases and writes what each came to', async () => {
    const record = await fromTestStart((testStartedAt) => runCases(chosenCases(), testStartedAt))
    if (env.EVALS_BASELINE === '1' && record.skipped.length > 0) {
      // A baseline that lacks cases would let the deploy gate pass without them. The run is in .evals/.
      throw new Error(
        `baseline.json not written: the run left ${record.skipped.length} case(s) (${record.skipped.join(', ')}). ` +
          'Its results are in .evals/; run the whole set again with more time or budget.',
      )
    } else if (env.EVALS_BASELINE === '1') {
      const baseline: Baseline = {
        commit: record.commit,
        ranAt: record.ranAt,
        setup: record.setup,
        results: record.results,
      }
      writeJson(BASELINE, { ...baseline, spentUsd: record.spentUsd, summary: record.summary })
    } else if (env.EVALS_COMPARE !== '0') {
      const compared = compareWithBaseline(record.results, readJson<Baseline>(BASELINE))
      console.log(JSON.stringify({ event: 'eval_compared', ...compared }))
    }
    expect(record.results.length).toBeGreaterThan(0)
  }, SUITE_TIMEOUT_MS)
})

const receipts = () =>
  receiptsFolder(process.cwd(), resolve(process.cwd(), git('rev-parse', '--git-common-dir')))

describe.runIf(mode === 'check')('the agent configuration', () => {
  it('is no worse than the baseline when it changed since then', async () => {
    // The decisions (reuse, the judge, what is recorded) are in `checkWithRecord`, which suite.test.ts proves.
    const revision = env.EVALS_REVISION === undefined ? undefined : Number(env.EVALS_REVISION)
    const proposal = revision === undefined ? undefined : await candidate(getDb(), revision)
    if (proposal && proposal.digest !== env.EVALS_DIGEST) throw new Error('Wrong evaluation revision')
    let evidence: string | undefined
    const checked = await fromTestStart(async (testStartedAt) => {
      const baseline = proposal
        ? (JSON.parse(proposal.baseline) as Baseline)
        : readJson<Baseline>(BASELINE)
      const changedPaths = [
        ...git('diff', '--name-only', baseline.commit, 'HEAD').split('\n'),
        ...git('diff', '--name-only', 'HEAD').split('\n'),
      ].filter(Boolean)
      const quick = proposal?.quick ?? readJson<EvalCase[]>(CASES).filter((c) => c.quick)
      let pinned = proposal?.inputs
      let initial = true
      return checkWithRecord(testStartedAt, {
        candidate: !!proposal,
        baseline,
        quickIds: quick.map((c) => c.id),
        changedPaths,
        quickCases: quick.length,
        judgeCases: blockedIssues.length,
        readSetup: async () => {
          const first = initial
          initial = false
          if (proposal && revision !== undefined) {
            const snapshot = first ? proposal : await candidate(getDb(), revision)
            return { ...(await currentSetup(quick, snapshot.inputs)), candidate: snapshot.digest }
          }
          const inputs = await evaluationInputs(getDb(), quick)
          if (first) pinned = inputs
          return currentSetup(quick, inputs)
        },
        runQuick: async (startedAt) => {
          const { results, skipped } = await runCases(
            quick,
            startedAt,
            pinned,
            proposal?.instructions,
          )
          return { results, skipped }
        },
        runJudge: async () => {
          const failures: string[] = []
          for (const issue of blockedIssues)
            await answersBlocked(issue).catch((e: Error) =>
              failures.push(`${issue.name}: ${e.message}`),
            )
          return failures
        },
        fingerprint: (setup) =>
          proposal
            ? setup.candidate
            : fingerprint({
                root: process.cwd(),
                setup,
                baseline: readFileSync(BASELINE, 'utf8'),
                cases: readFileSync(CASES, 'utf8'),
              }),
        find: (print) => findPass(receipts(), print),
        record: (pass) => {
          recordPass(receipts(), pass)
          evidence = pass.fingerprint
        },
        commit: () => git('rev-parse', 'HEAD'),
      })
    })
    console.log(JSON.stringify({ event: 'eval_check', ...checked }))
    expect(checked.reasons).toEqual([])
    expect(checked.ok).toBe(true)
    if (revision !== undefined) {
      if (!checked.recorded || !evidence) throw new Error('No complete measured pass')
      await measured(getDb(), revision, evidence)
    }
  })
})

// The readiness judge on issues that cannot be done where they run (#238). The judge is a model, so only a live
// answer shows that its prompt gets them: a fix under `.github/`, and a package version that is not published.
// In `check` mode the judge runs inside the check above, so that a pass is recorded only when it passed too.
describe.runIf(mode === 'judge')('the readiness judge', () => {
  it.each(blockedIssues)('answers blocked for $name', async (issue) => {
    const read = await answersBlocked(issue)
    expect(read.verdict).toBe('blocked')
    expect(read.missing).toMatch(issue.mentions)
  }, 300_000)
})
