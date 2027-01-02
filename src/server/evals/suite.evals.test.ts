// The evaluation suite against real agents, a real sandbox and the factory's data. It costs
// money and runs only through `npm run evals`, `npm run evals:cases` or `npm run evals:check`, never with the
// unit or integration tests.
//
//   EVALS_MODE      cases | run | check (default run)
//   EVALS_SET       quick | all (run; default quick)
//   EVALS_CASES     comma-separated case ids, instead of a set
//   EVALS_BUDGET_USD    no case starts once this is spent (default 15)
//   EVALS_REPEAT_BUDGET_USD  check: no repeat of a failed quick case starts once this is spent, apart from the budget (default 2, 0 for none)
//   EVALS_CONCURRENCY   cases at a time (check: the quick set, bounded by the free sandbox slots; run: 2)
//   EVALS_START_MARGIN_MIN  no case starts when less than this is left of the 4 hour test time (default: the longest sandbox limit + 10)
//   EVALS_BASELINE=1    write the run as evals/baseline.json
//   EVALS_HELD_OUT      check: held-out cases drawn beside the quick set (default 3, 0 for none)
//   EVALS_SEED          check: the seed of the held-out draw, to repeat one (default: a new seed)
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { getDb } from '../db'
import { checkSetupTimeoutMs, startCheckDatabase } from './check-database'
import { integrationBranch } from '../factory/branches'
import { factoryDeps, githubAppFromEnv } from '../factory/deps'
import { optionsFor } from '../factory/engine-models'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import type { SlotSource } from '../factory/sandbox-slot'
import { resolveTimeouts } from '../factory/run-limit'
import { overlayRunLimitMs } from '../factory/overlay'
import { labelsWithRepoChoice, loadRepoConfig } from '../factory/repo-config'
import { fetchIssue, fetchRepositoryPrivate } from '../github/issues'
import { modelReadinessJudge } from '../scheduler/judge'
import { parseReadiness, readinessMessage } from '../scheduler/readiness'
import type { KnowledgeSource } from '../knowledge/source'

import {
  factoryCheckout,
  findPass,
  fingerprint,
  receiptsFolder,
  recordPass,
} from './check-receipt'
import {
  FACTORY_REPOSITORY,
  candidateId,
  drawHeldOut,
  markQuick,
  newSeed,
  selectCandidates,
  type Candidate,
  type EvalCase,
} from './cases'
import { compareWithBaseline, failedForEnvironment, summarize, type Baseline } from './compare'
import { deliveredCandidates, publicRepositories, toCase } from './extract'
import { candidate, measured, evaluationInputs, type EvaluationInputs } from './configuration-check'
import { judgeCase } from './judge-case'
import { heldOutChoice, looptraceDraw, pairedExperiment, type HeldOutDraw } from './looptrace-experiment'
import { runCase } from './run-case'
import {
  DEFAULT_REPEAT_BUDGET_USD,
  E2B_USD_PER_MS,
  SUITE_TIMEOUT_MS,
  agentSetup,
  baselineResultsFor,
  checkConcurrency,
  checkWithRecord,
  fromTestStart,
  parseConcurrency,
  parseMarginMinutes,
  readRunRecords,
  runSuiteFromTestStart,
  startMarginFor,
  unstableCases,
  writeJson,
  writeRunOutcome,
  type HeldOutRun,
} from './suite'

const CASES = 'evals/cases.json'
const BASELINE = 'evals/baseline.json'
const env = process.env
const mode = env.EVALS_MODE ?? 'run'
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

let database: ReturnType<typeof startCheckDatabase> | undefined
// The copy's transfers grow with the source, so the hook around them does too (#2000).
const setupMs = await checkSetupTimeoutMs(env)
beforeAll(async () => {
  database = startCheckDatabase(env)
  getStorageManager().configure((await database.ready).storage)
}, setupMs)
afterAll(async () => {
  try {
    await getStorageManager().dispose()
  } finally {
    await database?.dispose()
  }
}, 5 * 60_000)

/** The factory's agents and sandbox, with a knowledge base that records no delivery in the database. */
async function evalDeps(inputs: EvaluationInputs, repository: string, issueLabels: string[]) {
  // The environment a task's run reads (job-deps.ts): the agents and models the owner chose in the panel win.
  const deps = factoryDeps(inputs.env)
  // The agents a task of this repository gets: the issue's labels, then the owner's choice for the repository.
  const config = inputs.configs.get(repository)!
  const labels = labelsWithRepoChoice(issueLabels, config)
  const builder = typeof deps.harness === 'function' ? deps.harness(labels) : deps.harness
  const chosen = typeof deps.reviewer === 'function' ? deps.reviewer(labels, builder.name) : deps.reviewer
  const planner = deps.planner?.(labels, builder.name)
  // `null` is a security agent that could not start: every approval is then blocked, as in `Run`.
  const security = deps.security ? ((await deps.security(labels)) ?? null) : undefined
  const reviewer = chosen ?? builder
  // The lens the factory would run for this task: the reviewer's agent unless one is chosen (#701).
  const lens = deps.lens?.(reviewer.name)
  const knowledge: KnowledgeSource | undefined = deps.knowledge && {
    ...deps.knowledge,
    delivered: async () => {},
  }
  return {
    sandbox: deps.sandbox,
    builder,
    reviewer,
    ...(planner ? { planner } : {}),
    ...(lens ? { lens } : {}),
    ...(security !== undefined ? { security } : {}),
    author: deps.author,
    knowledge,
    // The time a task of this repository gets: the owner's limit, else the default, lowered by its overlay.
    timeouts: resolveTimeouts(DEFAULT_TIMEOUTS, config.runLimitMs, overlayRunLimitMs(config.overlay)),
    // What a task of this repository adds to the factory's configuration, applied as `Run` applies it.
    ...(config.overlay ? { overlay: config.overlay } : {}),
  }
}

/** The agents each repository of the cases gets, with their models, keyed by repository. */
async function currentSetup(cases: EvalCase[], inputs: EvaluationInputs) {
  const setup: Record<string, string> = {}
  for (const repository of [...new Set(cases.map((c) => c.repository))].sort()) {
    const { builder, reviewer, planner, security, lens } = await evalDeps(inputs, repository, [])
    const skills = inputs.skills.get(repository)
    if (skills?.version) {
      setup[repository + ' skills'] = createHash('sha256').update(JSON.stringify(skills)).digest('hex')
    }
    const effective = inputs.env
    const merger = effective.FACTORY_MERGER
    const one = agentSetup(
      effective,
      builder.name,
      reviewer.name,
      optionsFor,
      planner?.name,
      merger && merger !== builder.name ? merger : undefined,
      security?.name,
      lens?.name,
    )
    for (const [key, value] of Object.entries(one)) setup[`${repository} ${key}`] = value
  }
  return setup
}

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
  proposal?: Pick<Awaited<ReturnType<typeof candidate>>, 'skills' | 'target' | 'checkout'> & {
    instructions?: Awaited<ReturnType<typeof candidate>>['instructions']
  },
  /** The quick cases that passed in the baseline: a measured failure of one runs again (#2051). */
  repeatIds?: string[],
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
        {
          ...prepared.get(id)!,
          judgeCase,
          instructions: proposal?.instructions,
          skillConfig: proposal
            ? { ...proposal.skills, evaluationCheckout: proposal.checkout }
            : inputs.skills.get(c.repository),
          skillRepository: proposal?.target,
          checkout: proposal?.checkout,
        },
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
      ...(repeatIds
        ? {
            repeat: {
              ids: repeatIds,
              budgetUsd: Number(env.EVALS_REPEAT_BUDGET_USD ?? DEFAULT_REPEAT_BUDGET_USD),
            },
          }
        : {}),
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
    spentUsd: ran.spentUsd,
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

/** The longest run a delivered task may have taken to become a case. */
const MAX_CASE_DURATION_MS = 35 * 60_000

/**
 * A delivered task as a case: its issue, the integration branch commit its work started from (#1993) and its
 * repository's configuration.
 */
async function caseOf(candidate: Candidate, app: ReturnType<typeof githubAppFromEnv>): Promise<EvalCase> {
  const { token } = await app.installationToken(candidate.repository)
  const read = async <T,>(repo: string, path: string, what: string): Promise<T> => {
    const answer = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
    })
    if (!answer.ok) throw new Error(`GitHub answered ${answer.status} reading ${repo}@${what}`)
    return (await answer.json()) as T
  }
  return toCase(candidate, {
    issue: (repo, n) => fetchIssue(repo, n, token),
    parentOf: async (repo, sha) =>
      (await read<{ parents: { sha: string }[] }>(repo, `commits/${sha}`, sha)).parents[0].sha,
    mergeBase: async (repo, a, b) =>
      (await read<{ merge_base_commit: { sha: string } }>(repo, `compare/${a}...${b}`, `${a}...${b}`))
        .merge_base_commit.sha,
    config: async (repo) => {
      const config = await loadRepoConfig(getDb(), repo)
      return { integrationBranch: integrationBranch(config), egress: config.egress, fixes: config.fixes, integrationChecks: config.integrationChecks, riskPatterns: config.riskPatterns }
    },
  })
}

/**
 * The repositories of `pool` a case can clone: those GitHub says are public (#1716). One left out is logged, so a
 * suite that shrinks says why.
 */
async function publicOf(pool: Candidate[], app: ReturnType<typeof githubAppFromEnv>): Promise<Set<string>> {
  const found = await publicRepositories(
    pool.map((c) => c.repository),
    async (repo) => fetchRepositoryPrivate(repo, (await app.installationToken(repo)).token),
  )
  const left = [...new Set(pool.map((c) => c.repository))].filter((repo) => !found.has(repo))
  if (left.length > 0) console.warn(`evals: tasks of ${left.join(', ')} left out, the repository is not public or could not be read`)
  return found
}

/** How many held-out cases a check builds for each one it draws: the pool LoopTrace draws from (#1769). */
const HELD_OUT_POOL_FACTOR = 3

/**
 * The held-out pool of a check (#1658, #1769): delivered tasks of the quick set's repositories that
 * `evals/cases.json` does not hold, ranked by `seed`, up to `HELD_OUT_POOL_FACTOR` times `count` of them. Only those
 * repositories, since the check's agents and inputs are read for them. A task that cannot be turned into a case is
 * passed over for the next one the seed ranks. `build` makes the case of another of those tasks by its id, for an
 * item LoopTrace drew that an earlier check synced.
 */
async function heldOutPool(
  quick: EvalCase[],
  seed: string,
  count: number,
): Promise<{ pool: EvalCase[]; build: (id: string) => Promise<EvalCase | undefined> }> {
  if (count <= 0) return { pool: [], build: async () => undefined }
  const repositories = new Set(quick.map((c) => c.repository))
  const delivered = (await deliveredCandidates(getDb())).filter((c) => repositories.has(c.repository))
  const fixedIds = [...readJson<EvalCase[]>(CASES).map((c) => c.id), ...quick.map((c) => c.id)]
  const app = githubAppFromEnv(env)
  const ranked = drawHeldOut(delivered, {
    fixedIds,
    count: delivered.length,
    seed,
    maxDurationMs: MAX_CASE_DURATION_MS,
    publicRepositories: await publicOf(delivered, app),
  })
  const tried = new Set<number>()
  const make = async (candidate: Candidate): Promise<EvalCase | undefined> => {
    tried.add(candidate.taskId)
    try {
      return await caseOf(candidate, app)
    } catch (error) {
      console.warn(`evals: held-out task ${candidate.taskId} could not become a case (${String(error)})`)
      return undefined
    }
  }
  const pool: EvalCase[] = []
  for (const candidate of ranked) {
    if (pool.length >= count * HELD_OUT_POOL_FACTOR) break
    const made = await make(candidate)
    if (made) pool.push(made)
  }
  const build = async (id: string) => {
    const candidate = ranked.find((c) => candidateId(c) === id && !tried.has(c.taskId))
    return candidate ? make(candidate) : undefined
  }
  return { pool, build }
}

describe.runIf(mode === 'cases')('the cases', () => {
  it('are written from the tasks the factory delivered', async () => {
    const app = githubAppFromEnv(env)
    const pool = await deliveredCandidates(getDb())
    const chosen = selectCandidates(pool, {
      count: Number(env.EVALS_COUNT ?? 30),
      maxDurationMs: MAX_CASE_DURATION_MS,
      publicRepositories: await publicOf(pool, app),
    })
    const cases: EvalCase[] = []
    for (const candidate of chosen) cases.push(await caseOf(candidate, app))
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
      // Read before this run starts, so its own results never count as history (#2051).
      const unstable = unstableCases(
        quick.map((c) => c.id),
        baseline,
        readRunRecords('.evals'),
      )
      const passedBefore = new Set(baseline.results.filter((r) => r.passed).map((r) => r.id))
      let pinned = proposal?.inputs
      let deploy: Parameters<typeof runCases>[3]
      let initial = true
      let draw: HeldOutDraw | undefined
      const candidateName = () =>
        proposal ? `revision ${revision} ${proposal.digest.slice(0, 12)}` : git('rev-parse', 'HEAD')
      return checkWithRecord(testStartedAt, {
        candidate: !!proposal,
        baseline,
        quickIds: quick.map((c) => c.id),
        unstable,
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
          const inputs = await evaluationInputs(getDb(), quick, FACTORY_REPOSITORY)
          const skills = inputs.skills.get(FACTORY_REPOSITORY)!
          const checkout = factoryCheckout(process.cwd())
          if (first) {
            pinned = inputs
            deploy = { skills, checkout, target: FACTORY_REPOSITORY }
          }
          const setup = await currentSetup(quick, inputs)
          if (skills.version || checkout.length) {
            setup['factory skills'] = createHash('sha256').update(JSON.stringify({ skills, checkout })).digest('hex')
          }
          return setup
        },
        runQuick: async (startedAt) => {
          const seed = env.EVALS_SEED || newSeed()
          const count = Number(env.EVALS_HELD_OUT ?? 3)
          const { pool, build } = await heldOutPool(quick, seed, count)
          // The draw is LoopTrace's (#1769); when it is not reached, the factory draws by its own seed as before.
          draw = pool.length
            ? await looptraceDraw({
                env,
                fixed: proposal?.quick ?? readJson<EvalCase[]>(CASES),
                suite: readJson<EvalCase[]>(CASES),
                pool,
                count,
                seed,
                candidate: candidateName(),
              })
            : undefined
          if (draw?.status === 'reached') {
            // An item an earlier check synced is not in this pool: its case is built when its task can be.
            for (const item of draw.drawn) {
              if (!item.caseId || pool.some((c) => c.id === item.caseId && c.baseSha === item.baseCommit)) continue
              const made = await build(item.caseId)
              if (made) pool.push(made)
            }
          }
          const choice = heldOutChoice(draw, pool, count, seed)
          const drawn = choice.cases
          const { results, skipped } = await runCases(
            [...quick, ...drawn],
            startedAt,
            pinned,
            proposal ?? deploy,
            quick.filter((c) => passedBefore.has(c.id)).map((c) => c.id),
          )
          const drawnIds = new Set(drawn.map((c) => c.id))
          // The held-out cases are reported apart; one the run left is unmeasured there, never in the quick set.
          const heldOut: HeldOutRun | undefined = choice.ids.length
            ? {
                seed: choice.seed,
                ids: choice.ids,
                results: results.filter((r) => drawnIds.has(r.id)),
                ...(choice.missing.length ? { missing: choice.missing } : {}),
              }
            : undefined
          console.log(
            JSON.stringify({
              event: 'eval_held_out',
              seed: choice.seed,
              ids: choice.ids,
              drawnBy: draw?.status === 'reached' ? 'looptrace' : 'factory',
            }),
          )
          return {
            results: results.filter((r) => !drawnIds.has(r.id)),
            skipped: skipped.filter((id) => !drawnIds.has(id)),
            ...(heldOut ? { heldOut } : {}),
          }
        },
        // Each check is a paired experiment in LoopTrace; only an `inferior` verdict refuses (#1668).
        paired: (ran) =>
          pairedExperiment({
            env,
            fixed: proposal?.quick ?? readJson<EvalCase[]>(CASES),
            suite: readJson<EvalCase[]>(CASES),
            draw,
            baseline,
            candidate: candidateName(),
            run: ran,
          }),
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
        // In auto a recorded pass activates a configuration with no person, so it needs a comparison with power.
        requirePairedPower: env.FACTORY_EVALUATION_MODE === 'auto',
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

const blockedIssues = [
  {
    name: 'a fix under .github/',
    title: 'The release workflow publishes with the wrong token',
    body: 'The job `publish` in `.github/workflows/release.yml` reads `NPM_TOKEN` from the wrong secret.\nChange it to `NPM_PUBLISH_TOKEN` and the release workflow publishes again.\nDone when the next release run passes.',
    mentions: /\.github|workflow/i,
  },
  {
    name: 'an unpublished package version',
    title: 'Use the new gateway API from @getloopscale/loopzero-sdk 99.0.0',
    body: 'Upgrade `@getloopscale/loopzero-sdk` to 99.0.0 and call `gateway.route()` from `src/server/routes/hook.ts`.\n@getloopscale/loopzero-sdk 99.0.0 is not published yet: it is waiting for its release.\nDone when `npm test` passes with the new call.',
    mentions: /@getloopscale\/loopzero-sdk/i,
  },
]
async function answersBlocked({
  title,
  body,
  mentions,
}: (typeof blockedIssues)[number]): Promise<void> {
  const answer = await modelReadinessJudge()(
    readinessMessage({ repository: 'o/app', issueNumber: 1, title, body }),
  )
  const read = parseReadiness(answer.response)
  expect(read.verdict).toBe('blocked')
  expect(read.missing).toMatch(mentions)
}

// The readiness judge on issues that cannot be done where they run (#238). The judge is a model, so only a live
// answer shows that its prompt gets them: a fix under `.github/`, and a package version that is not published.
// In `check` mode the judge runs inside the check above, so that a pass is recorded only when it passed too.
describe.runIf(mode === 'judge')('the readiness judge', () => {
  it.each(blockedIssues)('answers blocked for $name', (issue) => answersBlocked(issue), 300_000)
})
