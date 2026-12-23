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
  try {
    await usage(env)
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
    return {
      reasons: [
        timedOut
          ? 'Candidate evaluation timed out'
          : 'Candidate evaluation could not start or complete',
      ],
      cases: results,
      comparison: compareWithBaseline(results, previous),
      costNotes: notes,
    }
  }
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
      ],
      cases: results,
      comparison: available,
      costNotes: [...available.costNotes, ...notes],
    }
  }
  const reasons = [...checked.reasons]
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
