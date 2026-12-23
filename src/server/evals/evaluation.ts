import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { sandboxProviderFromEnv } from '../factory/sandbox-provider'
import type { EvalCase } from './cases'
import {
  answersBlocked,
  blockedIssues,
  currentSetup,
  caseSettings,
  setupForCases,
} from './check-inputs'
import { fingerprintBlobs, receiptsFolder, recordPass, type Pass } from './check-receipt'
import { compareWithBaseline, type Baseline, type CaseResult, type Comparison } from './compare'
import {
  DeliveryFailure,
  EvaluationTimeout,
  candidate,
  credentials,
  deployedJudge,
  type Delivery,
  type Environment,
} from './evaluation-sandbox'
import { cost, SpendingLimit, usage } from './evaluation-usage'
import { judgeCase, unmeasured } from './judge-case'
import { checkWithRecord, SUITE_TIMEOUT_MS, suiteTimes } from './suite'

export type Evaluation = {
  reasons: string[]
  costNotes: string[]
  cases?: CaseResult[]
  comparison?: Comparison
  record?: () => void
}

type Counters = Awaited<ReturnType<typeof usage>>
const EPSILON_USD = 1e-9
const usd = (n: number) => '$' + Math.max(0, n).toFixed(3)

/** Reads the account once the candidate sandbox has stopped. What no case window
 * measured is reported on its own line, never added to a case. A reading that
 * cannot be taken or does not add up is a reason, so the run is not a pass. */
async function wholeRun(
  env: NodeJS.ProcessEnv,
  opening: Counters,
  windows: { agentUsd: number; sandboxUsd: number },
  notes: string[],
): Promise<string | undefined> {
  try {
    const closing = await usage(env).catch((error) => {
      if (error instanceof SpendingLimit) return error.counters
      throw error
    })
    const total = cost(opening, closing, true)
    const agentUsd = total.agentUsd - windows.agentUsd
    const sandboxUsd = total.sandboxUsd - windows.sandboxUsd
    if (agentUsd < -EPSILON_USD || sandboxUsd < -EPSILON_USD) throw new Error('Incomplete usage')
    notes.push(
      `Whole candidate run — provider reported ${usd(total.agentUsd)} agent, ${usd(total.sandboxUsd)} sandbox; ` +
        `outside the measured case windows (installation, between cases, teardown) ${usd(agentUsd)} agent, ${usd(sandboxUsd)} sandbox`,
    )
    if (closing.sandboxUsd >= closing.sandboxLimitUsd)
      return 'Evaluation spending limit reached during the candidate run'
    return undefined
  } catch {
    return 'Could not verify provider usage for the whole candidate run'
  }
}

export async function evaluate(
  repo: string,
  sha: string,
  paths: string[],
  abort: AbortSignal,
  base: string,
  trial: boolean,
): Promise<Evaluation> {
  const started = Date.now()
  const signal = AbortSignal.any([abort, AbortSignal.timeout(SUITE_TIMEOUT_MS)])
  const env = process.env
  const baseline = readFileSync('evals/baseline.json', 'utf8')
  const cases = readFileSync('evals/cases.json', 'utf8')
  const quick = (JSON.parse(cases) as EvalCase[]).filter((c) => c.quick)

  let account: ReturnType<typeof credentials>
  try {
    account = credentials(env)
  } catch {
    return {
      reasons: [
        'Missing or reused evaluation credentials. Check the dedicated sandbox, GitHub and agent accounts.',
      ],
      costNotes: [],
    }
  }
  const inputs = await Promise.all(quick.map(caseSettings))
  const setup = setupForCases(quick, inputs)
  const { key, github, agents } = account
  const candidateEnv: Environment = {
    provider: sandboxProviderFromEnv({
      FACTORY_SANDBOX: 'e2b',
      E2B_API_KEY: key,
      E2B_MAX_SESSION_MS: env.EVALUATION_MAX_SESSION_MS,
    }),
    github,
    agents,
    signal,
  }
  // The candidate's evaluation account cannot list or control the judge sandboxes.
  const judgeEnv: Environment = { provider: sandboxProviderFromEnv(), github, agents: [], signal }
  const previous = JSON.parse(baseline) as Baseline
  const results = quick.map((c) => unmeasured(c, 'Case did not start'))
  const deliveries = new Map<string, Delivery>()
  const notes: string[] = []
  // The account is the evaluation's alone, so everything it meters from here to the
  // last reading is this run: installation, case windows, the gaps and teardown.
  let opening: Counters
  const windows = { agentUsd: 0, sandboxUsd: 0 }
  try {
    opening = await usage(env)
  } catch {
    return {
      reasons: ['Could not verify the evaluation account spending limit and usage.'],
      costNotes: [],
    }
  }
  let blobs: Map<string, Buffer>
  try {
    blobs = await candidate(
      candidateEnv,
      repo,
      sha,
      { base, ...deployedJudge() },
      quick,
      async (c) => inputs[quick.indexOf(c)],
      async (c, deliver) => {
        const start = Date.now()
        const result = results[quick.indexOf(c)]
        try {
          const before = await usage(env)
          let delivery: Delivery | undefined
          try {
            delivery = await deliver()
            result.reason = 'Delivery received, judge did not start'
          } catch (error) {
            result.reason =
              error instanceof EvaluationTimeout || signal.aborted
                ? 'Candidate timed out'
                : error instanceof DeliveryFailure
                  ? error.message
                  : 'Missing delivery or unreadable evidence'
          }
          // The provider meters failed passes too. A valid bundle alone cannot
          // advance to judgement without both readings.
          const after = await usage(env).catch((error) => {
            if (error instanceof SpendingLimit) return error.counters
            throw error
          })
          const spending = cost(before, after, true)
          windows.agentUsd += spending.agentUsd
          windows.sandboxUsd += spending.sandboxUsd
          result.costUsd = spending.agentUsd
          notes.push(
            `${c.id} — provider reported $${spending.agentUsd.toFixed(3)} agent, $${spending.sandboxUsd.toFixed(3)} sandbox`,
          )
          if (after.sandboxUsd >= after.sandboxLimitUsd)
            result.reason += '. Evaluation spending limit reached'
          else if (!spending.agentUsd) result.reason += '. Missing agent usage'
          else if (delivery) deliveries.set(c.id, delivery)
        } catch {
          result.reason += '. Could not verify provider usage'
        } finally {
          result.durationMs = Date.now() - start
        }
      },
    )
  } catch (error) {
    const timedOut = signal.aborted || error instanceof EvaluationTimeout
    const unaccounted = await wholeRun(env, opening, windows, notes)
    return {
      reasons: [
        timedOut
          ? 'Candidate evaluation timed out'
          : 'Candidate evaluation could not start or complete',
        ...(unaccounted ? [unaccounted] : []),
      ],
      cases: results,
      comparison: compareWithBaseline(results, previous),
      costNotes: notes,
    }
  }
  const unaccounted = await wholeRun(env, opening, windows, notes)
  for (const [i, c] of quick.entries()) {
    const delivery = deliveries.get(c.id)
    if (!delivery) continue
    const { costUsd, durationMs } = results[i]
    try {
      const judged = await judgeCase(judgeEnv, c, delivery, trial)
      results[i] = { ...judged, costUsd, durationMs }
    } catch (error) {
      results[i].reason =
        error instanceof EvaluationTimeout || signal.aborted
          ? 'Judge timed out'
          : 'Judge failed to verify the delivered branch'
    }
  }
  const print = () => fingerprintBlobs({ setup, baseline, cases }, blobs)
  let comparison: Comparison | undefined
  let receipt: Pass | undefined
  let checked: Awaited<ReturnType<typeof checkWithRecord>>
  try {
    checked = await checkWithRecord(started, {
      baseline: previous,
      changedPaths: paths,
      quickIds: quick.map((c) => c.id),
      quickCases: quick.length,
      judgeCases: blockedIssues.length,
      onComparison: (value) => {
        comparison = value
      },
      readSetup: async () => setup,
      runQuick: async () => ({ results, skipped: [] }),
      runJudge: async () => {
        const failures: string[] = []
        for (const issue of blockedIssues) {
          try {
            await answersBlocked(issue)
          } catch {
            failures.push(issue.name)
          }
        }
        return failures
      },
      fingerprint: print,
      find: () => undefined,
      commit: () => sha,
      record: (pass) => {
        receipt = pass
      },
    })
  } catch {
    const timedOut = signal.aborted || Date.now() >= suiteTimes(started).abandonAtMs
    const available = comparison ?? compareWithBaseline(results, previous)
    return {
      reasons: [
        timedOut ? 'Evaluation check timed out' : 'Could not complete the trusted evaluation check',
        ...(unaccounted ? [unaccounted] : []),
      ],
      cases: results,
      comparison: available,
      costNotes: [...available.costNotes, ...notes],
    }
  }
  const reasons = [...checked.reasons]
  if (unaccounted) reasons.push(unaccounted)
  if (!receipt || !checked.recorded || !checked.ok || !checked.ran)
    reasons.push(checked.notRecorded ?? 'No complete evaluation')
  try {
    if (
      signal.aborted ||
      JSON.stringify(await currentSetup(quick)) !== JSON.stringify(setup) ||
      JSON.stringify(await Promise.all(quick.map(caseSettings))) !== JSON.stringify(inputs)
    )
      reasons.push('Evaluation expired or setup changed')
  } catch {
    reasons.push('Could not confirm the evaluation setup')
  }
  const pass = receipt
  return {
    reasons,
    comparison,
    cases: results,
    costNotes: [...checked.costNotes, ...notes],
    record:
      pass && !reasons.length
        ? () => {
            signal.throwIfAborted()
            if (
              baseline !== readFileSync('evals/baseline.json', 'utf8') ||
              cases !== readFileSync('evals/cases.json', 'utf8')
            )
              throw new Error('Evaluation inputs changed')
            const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
              encoding: 'utf8',
            }).trim()
            recordPass(receiptsFolder(process.cwd(), common), pass)
          }
        : undefined,
  }
}
