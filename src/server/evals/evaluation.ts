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
import { judgeCase, trialOnlyReason, unmeasured } from './judge-case'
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
  read: () => Promise<Counters>,
  opening: Counters,
  windows: { agentUsd: number; sandboxUsd: number },
  notes: string[],
): Promise<string | undefined> {
  try {
    const closing = await read()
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
  // Some providers never settle, even after cancellation. Stop waiting at the
  // suite deadline and let the job use its own live lease to publish the refusal.
  async function within<T>(start: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    let interrupt!: () => void
    const ended = new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason)
      signal.addEventListener('abort', interrupt, { once: true })
    })
    try {
      const result = await Promise.race([start(), ended])
      signal.throwIfAborted()
      return result
    } finally {
      signal.removeEventListener('abort', interrupt)
    }
  }
  const env = process.env
  const baseline = readFileSync('evals/baseline.json', 'utf8')
  const cases = readFileSync('evals/cases.json', 'utf8')
  const quick = (JSON.parse(cases) as EvalCase[]).filter((c) => c.quick)

  const previous = JSON.parse(baseline) as Baseline
  const observations = new Set<string>()
  const results = quick.map((c) => {
    const reason = trialOnlyReason(c)
    if (reason) observations.add(c.id)
    return unmeasured(c, reason ?? 'Case did not start')
  })
  const selected = trial ? quick : quick.filter((c) => !observations.has(c.id))
  const startupFailure = (reason: string): Evaluation => ({
    reasons: [signal.aborted ? 'Evaluation timed out during setup' : reason],
    cases: results,
    comparison: compareWithBaseline(results, previous),
    costNotes: [],
  })
  if (!selected.length) return startupFailure('No independently runnable quick cases')
  let account: ReturnType<typeof credentials>
  try {
    account = credentials(env)
  } catch {
    return startupFailure(
      'Missing or reused evaluation credentials. Check the dedicated sandbox, GitHub and agent accounts.',
    )
  }
  let inputs: Awaited<ReturnType<typeof caseSettings>>[]
  let setup: ReturnType<typeof setupForCases>
  let candidateEnv: Environment
  let judgeEnv: Environment
  try {
    inputs = await within(() => Promise.all(quick.map(caseSettings)))
    setup = setupForCases(quick, inputs)
    const { key, github, agents } = account
    candidateEnv = {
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
    judgeEnv = { provider: sandboxProviderFromEnv(), github, agents: [], signal }
  } catch {
    return startupFailure('Could not prepare the evaluation settings or sandbox providers')
  }
  const deliveries = new Map<string, Delivery>()
  const notes: string[] = []
  // The account is the evaluation's alone, so everything it meters from here to the
  // last reading is this run: installation, case windows, the gaps and teardown.
  let opening: Counters
  const windows = { agentUsd: 0, sandboxUsd: 0 }
  try {
    opening = await within(() => usage(env, fetch, signal))
  } catch {
    return startupFailure('Could not verify the evaluation account spending limit and usage.')
  }
  // A reset or limit change in a gap invalidates the entire run, even when
  // both surrounding windows and the opening-to-closing total look plausible.
  let last = opening
  let invalidUsage = false
  async function read() {
    try {
      const next = await within(() => usage(env, fetch, signal)).catch((error) => {
        if (error instanceof SpendingLimit) return error.counters
        throw error
      })
      const prior = last
      last = next
      cost(prior, next, true)
      return next
    } catch (error) {
      invalidUsage = true
      throw error
    }
  }
  let blobs: Map<string, Buffer>
  try {
    const runCandidate = () =>
      candidate(
        candidateEnv,
        repo,
        sha,
        { base, ...deployedJudge() },
        selected,
        async (c) => inputs[quick.indexOf(c)],
        async (c, deliver) => {
          const start = Date.now()
          const result = results[quick.indexOf(c)]
          try {
            const before = await read()
            if (before.sandboxUsd >= before.sandboxLimitUsd) {
              result.reason = 'Evaluation spending limit reached'
              return
            }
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
            const after = await read()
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
    blobs = await within(runCandidate)
  } catch (error) {
    const timedOut = signal.aborted || error instanceof EvaluationTimeout
    const unaccounted = await wholeRun(read, opening, windows, notes)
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
  const unaccounted = await wholeRun(read, opening, windows, notes)
  for (const [i, c] of quick.entries()) {
    const delivery = deliveries.get(c.id)
    if (!delivery) continue
    const { costUsd, durationMs } = results[i]
    try {
      const judged = await within(() =>
        judgeCase(judgeEnv, c, delivery, trial, inputs[i].timeouts.checkMs),
      )
      if (judged.trialOnly) observations.add(c.id)
      results[i] = { ...judged, costUsd, durationMs }
    } catch (error) {
      results[i].reason =
        error instanceof EvaluationTimeout || signal.aborted
          ? 'Judge timed out'
          : 'Judge failed to verify the delivered branch'
    }
  }
  // Count unavailable references against the baseline's coverage threshold. Only
  // independently runnable cases can earn credit or appear in the receipt.
  const comparison = compareWithBaseline(results, previous)
  const required = results.filter((r) => !observations.has(r.id))
  if (!required.length || (observations.size > 0 && !comparison.ok))
    return {
      reasons: [
        ...(signal.aborted ? ['Evaluation timed out'] : []),
        ...(comparison.reasons.length
          ? comparison.reasons
          : ['No independently runnable quick cases']),
        ...(unaccounted ? [unaccounted] : []),
        ...(invalidUsage ? ['Could not verify consecutive provider usage readings'] : []),
      ],
      cases: results,
      comparison,
      costNotes: [...comparison.costNotes, ...notes],
    }
  const measuredSetup = observations.size
    ? { ...setup, independentCases: JSON.stringify(required.map((r) => r.id)) }
    : setup
  const print = () => fingerprintBlobs({ setup: measuredSetup, baseline, cases }, blobs)
  let receipt: Pass | undefined
  let checked: Awaited<ReturnType<typeof checkWithRecord>>
  try {
    checked = await checkWithRecord(started, {
      baseline: previous,
      changedPaths: paths,
      quickIds: required.map((c) => c.id),
      quickCases: required.length,
      judgeCases: blockedIssues.length,
      readSetup: async () => setup,
      runQuick: async () => ({ results: required, skipped: [] }),
      runJudge: async () => {
        const failures: string[] = []
        for (const issue of blockedIssues) {
          try {
            await within(() => answersBlocked(issue, signal))
          } catch {
            signal.throwIfAborted()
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
    return {
      reasons: [
        timedOut ? 'Evaluation check timed out' : 'Could not complete the trusted evaluation check',
        ...(unaccounted ? [unaccounted] : []),
      ],
      cases: results,
      comparison,
      costNotes: [...comparison.costNotes, ...notes],
    }
  }
  const reasons = [...checked.reasons]
  if (unaccounted) reasons.push(unaccounted)
  else if (invalidUsage) reasons.push('Could not verify consecutive provider usage readings')
  if (!receipt || !checked.recorded || !checked.ok || !checked.ran)
    reasons.push(checked.notRecorded ?? 'No complete evaluation')
  try {
    if (
      signal.aborted ||
      JSON.stringify(await within(() => currentSetup(quick))) !== JSON.stringify(setup) ||
      JSON.stringify(await within(() => Promise.all(quick.map(caseSettings)))) !==
        JSON.stringify(inputs)
    )
      reasons.push(signal.aborted ? 'Evaluation timed out' : 'Evaluation setup changed')
  } catch {
    reasons.push(
      signal.aborted
        ? 'Evaluation timed out confirming settings'
        : 'Could not confirm the evaluation setup',
    )
  }
  const pass = receipt
  return {
    reasons,
    comparison,
    cases: results,
    costNotes: [...checked.costNotes, ...notes],
    record:
      !trial && pass && !reasons.length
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
