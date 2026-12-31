import {
  explorationPrompt,
  journeyPrompt,
  reproducePrompt,
  verificationPrompt,
  type Staging,
} from '../agents/prompts/release-check'
import { admit } from '../factory/provider-pause'
import { readPause } from '../factory/provider-pause-store'

import {
  deliberateFailure,
  parseExploration,
  parseJourney,
  parseReproduction,
  parseVerification,
  type SeenEvidence,
  type SeenFinding,
} from './answer'
import {
  allowsReplay,
  blockRound,
  closeStartedIssues,
  endExpiredRounds,
  endJourney,
  filingTotals,
  keepShots,
  pendingFiling,
  recordReproduction,
  reportFinding,
  settleRound,
  startJourney,
  stopForQuota,
  type BlockDeps,
  type CleanupDeps,
  type Settled,
} from './apply'
import { EXPLORER, quotaPauseUntil, roundExpired, type PreflightFailure } from './decide'
import { evidenceOf, unnamedShots, type Shot } from './evidence'
import { roundProgress, type FiledFinding } from './facts'
import { JOURNEYS, NOT_LISTED, NO_ACCESS_BADGES, type Journey } from './journeys'

/**
 * Runs a round: one agent per journey, one that explores, a second agent over every finding, and
 * then `settleRound`. It decides nothing of its own: what an agent answered is read by `answer.ts`, recorded by
 * `apply.ts` and decided over by `decide.ts`. An agent that did not answer leaves its journey `unknown` and its
 * finding not reproduced, never a guess. An agent its quota stopped ends the round `blocked` until the quota is back.
 */

/**
 * What one agent pass ended with: its last words, or why it has none, and the screenshots it kept. `quota` says the
 * agent's quota stopped it, with when the quota comes back when it said.
 */
export type AgentRun =
  | { ok: true; answer: string; shots?: Shot[] }
  | { ok: false; reason: string; shots?: Shot[]; quota?: QuotaStopped }

export type QuotaStopped = { message: string; resumesAt?: string }

/** A pass the agents' quota stopped: no result, so the round stops for the quota instead of going on (#1558). */
class StoppedByQuota extends Error {
  constructor(
    readonly quota: QuotaStopped,
    readonly journey?: string,
  ) {
    super(`the quota ran out: ${quota.message}`)
  }
}

/** One agent pass, which throws `StoppedByQuota` when the quota stopped it. */
async function pass(deps: RoundDeps, prompt: string, label: string, journey?: string) {
  const run = await deps.agent(prompt, label)
  if (!run.ok && run.quota) throw new StoppedByQuota(run.quota, journey)
  return run
}

export type RoundDeps = BlockDeps &
  CleanupDeps & {
    staging: Staging
    /** One agent pass on staging in a sandbox of its own, with nothing kept from another pass. */
    agent: (prompt: string, label: string) => Promise<AgentRun>
    journeys?: readonly Journey[]
    /** Every delivery must verify the release and see staging take a canary before any agent runs. */
    preflight: (round: { tag: string; sha: string }) => Promise<PreflightFailure | undefined>
  }

const NO_ANSWER = 'The agent did not end with the answer asked for.'

/** The kept screenshots of a pass, by file name. */
type Kept = ReadonlyMap<string, number>

async function report(
  deps: RoundDeps,
  roundId: number,
  source: string,
  by: string,
  seen: SeenFinding[],
  kept: Kept,
) {
  for (const { evidence, ...finding } of seen) {
    await reportFinding(deps.db, roundId, {
      source,
      ...finding,
      evidence: evidenceOf(by, 'step', evidence, kept),
    })
  }
}

/** A failed journey whose agent named no finding is one itself: the oracle against what was seen. */
const ofJourney = (journey: Journey, observed: string): SeenFinding => ({
  title: `${journey.title}: the journey did not end as it must`,
  severity: 'high',
  steps: journey.steps.map((step, at) => `${at + 1}. ${step}`).join('\n'),
  expected: journey.oracle,
  actual: observed,
  evidence: [],
})

/** Account for each repository once. An access check can explain an alternative, never the proof itself. */
function noSuitableRepository(staging: Staging, evidence: SeenEvidence[]) {
  const pending = new Set(staging.repositories.map((name) => name.toLowerCase()))
  if (evidence.length !== pending.size) return false
  let proved = false
  for (const { did, saw, url } of evidence) {
    const match = /^(proof for|checked access for) (.+)$/.exec(did.toLowerCase())
    if (!match || !pending.delete(match[2])) return false
    if (match[1] === 'proof for') {
      if (!deliberateFailure(saw)) return false
      proved = true
    } else {
      const denied = NO_ACCESS_BADGES.some((badge) => badge.toLowerCase() === saw.toLowerCase())
      if (!denied && saw !== NOT_LISTED) return false
      if (!URL.canParse(url)) return false
      const page = new URL(url)
      if (page.origin !== new URL(staging.url).origin) return false
      if (!/^\/repositories\/?$/.test(page.pathname)) return false
    }
  }
  return proved
}

async function runJourney(deps: RoundDeps, roundId: number, journey: Journey) {
  await startJourney(deps.db, roundId, journey.key)
  const by = `journey:${journey.key}`
  const run = await pass(deps, journeyPrompt(deps.staging, journey), by, journey.key)
  const kept = await keepShots(deps.db, roundId, by, run.shots ?? [])
  const repositoryCount = journey.requiresUsableRepository ? deps.staging.repositories.length : 0
  const answer = run.ok ? parseJourney(run.answer, repositoryCount) : undefined
  if (!answer) {
    const observed = run.ok ? NO_ANSWER : `The agent did not finish: ${run.reason}`
    await endJourney(deps.db, roundId, journey.key, {
      passed: undefined,
      observed,
      evidence: unnamedShots(by, 'step', kept, []),
    })
    return
  }
  const missingTask = answer.passed !== undefined && journey.requiresTask && !answer.prepared
  const missingRepository =
    journey.requiresUsableRepository &&
    answer.prepared === false &&
    answer.passed === false &&
    answer.findings.length === 0 &&
    noSuitableRepository(deps.staging, answer.evidence)
  const missing = missingTask || missingRepository
  if (!missing && answer.passed !== undefined) {
    const seen =
      !answer.passed && answer.findings.length === 0
        ? [ofJourney(journey, answer.observed)]
        : answer.findings
    await report(deps, roundId, journey.key, by, seen, kept)
  }
  const named = [...answer.evidence, ...answer.findings.flatMap((finding) => finding.evidence)]
  await endJourney(deps.db, roundId, journey.key, {
    passed: missing ? undefined : answer.passed,
    observed: missingTask ? 'no such task to work on' : answer.observed,
    evidence: [
      ...evidenceOf(by, 'step', missing ? named : answer.evidence, kept),
      ...unnamedShots(by, 'step', kept, named),
    ],
  })
}

async function explore(deps: RoundDeps, roundId: number, journeys: readonly Journey[]) {
  const run = await pass(deps, explorationPrompt(deps.staging, journeys), EXPLORER)
  const seen = run.ok ? parseExploration(run.answer) : undefined
  if (!seen) return
  const kept = await keepShots(deps.db, roundId, EXPLORER, run.shots ?? [])
  await report(deps, roundId, EXPLORER, EXPLORER, seen, kept)
}

function replayEvidence(by: string, observed: string, pieces: SeenEvidence[], kept: Kept) {
  return [
    ...evidenceOf(by, 'second_pass', [{ did: '', saw: observed, url: '', shot: '' }], kept),
    ...evidenceOf(by, 'second_pass', pieces, kept),
    ...unnamedShots(by, 'second_pass', kept, pieces),
  ]
}

async function reproduce(deps: RoundDeps, roundId: number, expired: () => boolean) {
  const { findings } = await roundProgress(deps.db, roundId)
  for (const finding of findings.filter((f) => f.state === 'found')) {
    if (expired()) return
    const by = `reproduce:${finding.id}`
    const run = await pass(deps, reproducePrompt(deps.staging, finding), by)
    const kept = await keepShots(deps.db, roundId, by, run.shots ?? [])
    const verdict = run.ok ? parseReproduction(run.answer) : undefined
    const observed = verdict?.observed ?? (run.ok ? NO_ANSWER : run.reason)
    const pieces = verdict?.evidence ?? []
    await recordReproduction(deps.db, finding, {
      reproduced: verdict?.reproduced ?? false,
      symptom: verdict?.symptom,
      surface: verdict?.surface,
      evidence: replayEvidence(by, observed, pieces, kept),
    })
  }
}

async function verify(deps: RoundDeps, roundId: number, finding: FiledFinding) {
  const by = `verify:${finding.id}:round:${roundId}`
  const run = await deps.agent(verificationPrompt(deps.staging, finding), by)
  const verdict = run.ok ? parseVerification(run.answer) : undefined
  if (!verdict) return undefined
  const kept = await keepShots(deps.db, roundId, by, run.shots ?? [])
  return {
    result: verdict.result,
    observed: verdict.observed,
    evidence: replayEvidence(by, verdict.observed, verdict.evidence, kept),
  }
}

/**
 * Runs what is left of a round and settles it, then closes the `factory` issues it opened on the test
 * repositories (`closeStartedIssues`, #1927), whatever state it ended in. A journey that already ended is not
 * run again, so a job delivered twice goes on from where the first stopped; one left `running` by a worker that
 * stopped runs again.
 */
export async function runRound(deps: RoundDeps, roundId: number, attempt = 1): Promise<Settled> {
  const settled = await runRoundToEnd(deps, roundId, attempt)
  // A round still running waits for a filing claim and runs again; its journeys may still need their tasks.
  if (settled.state !== 'running') {
    const { round } = await roundProgress(deps.db, roundId)
    await closeStartedIssues(deps, round, deps.staging.repositories)
  }
  return settled
}

async function runRoundToEnd(deps: RoundDeps, roundId: number, attempt: number): Promise<Settled> {
  const journeys = deps.journeys ?? JOURNEYS
  const { round, journeys: rows, findings } = await roundProgress(deps.db, roundId)
  // A stopped browser round may still have outstanding issue writes.
  const pending = findings.some((f) => f.state === 'reproduced')
  if (round.state !== 'running') {
    // A late replay can supersede ordinary settlement, but never a timeout or block.
    if (findings.some((f) => pendingFiling(round, f, deps)))
      return settleRound(deps, roundId, { explored: allowsReplay(round, deps) })
    if (attempt > 1) return { state: round.state, ...filingTotals(findings) }
    throw new Error(`release check round ${roundId} already ended as ${round.state}`)
  }
  const now = () => deps.now?.() ?? new Date()
  const expired = () => roundExpired(round.startedAt, now())
  const finishExpired = async () => {
    await endExpiredRounds(deps.db, round.repository, now())
    return settleRound(deps, roundId, { explored: false })
  }
  if (expired()) return finishExpired()
  // Reproduction proves exploration finished, but verification may have been interrupted.
  const resuming =
    rows.every((j) => j.state !== 'planned' && j.state !== 'running') &&
    findings.some((f) => ['reproduced', 'filed', 'duplicate', 'held'].includes(f.state)) &&
    !findings.some((f) => f.state === 'found')
  const providerBlock = async (): Promise<PreflightFailure | undefined> => {
    const admission = admit(await readPause(deps.db), now())
    if (admission.kind === 'wait') return { step: 'provider', reason: admission.reason }
  }
  // On a filing retry, defer preflight until a closed finding actually needs a browser.
  const prepare = async (): Promise<Settled | undefined> => {
    const paused = await providerBlock()
    if (paused) return blockRound(deps, round, paused)
    let failure: PreflightFailure | undefined
    try {
      failure = await deps.preflight({ tag: round.tag, sha: round.sha })
    } catch (error) {
      failure = {
        step: 'preflight',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
    // Deployment and the canary can take minutes. Check again before dispatching the first agent.
    failure ??= await providerBlock()
    if (failure && !expired()) return blockRound(deps, round, failure)
  }
  let prepared = !resuming
  let blocked = prepared ? await prepare() : undefined
  if (expired()) return finishExpired()
  if (blocked) {
    // A previous delivery may have finished a reproduction during preflight.
    if (
      !pending &&
      !(await roundProgress(deps.db, roundId)).findings.some((f) => f.state === 'reproduced')
    )
      return blocked
  } else if (!resuming) {
    const open = new Set(
      rows.filter((j) => j.state === 'planned' || j.state === 'running').map((j) => j.journey),
    )
    try {
      for (const journey of journeys.filter((j) => open.has(j.key))) {
        await runJourney(deps, roundId, journey)
        if (expired()) return finishExpired()
      }
      await explore(deps, roundId, journeys)
      await reproduce(deps, roundId, expired)
    } catch (error) {
      if (!(error instanceof StoppedByQuota)) throw error
      // What the agents could not finish is no result: the round waits for the quota, never `incomplete`.
      return stopForQuota(
        deps.db,
        round,
        {
          journey: error.journey,
          message: error.quota.message,
          until: quotaPauseUntil(error.quota.resumesAt, now()),
        },
        now(),
      )
    }
    if (expired()) return finishExpired()
  }
  const settled = await settleRound(deps, roundId, {
    explored: !blocked,
    verify: async (finding) => {
      if (!prepared && !expired()) {
        blocked = await prepare()
        prepared = true
        // Deployment and the canary may have taken minutes since the last issue read.
        if (
          !blocked &&
          !expired() &&
          (finding.issueNumber === null ||
            !(await deps.issueClosed(round.repository, finding.issueNumber)))
        )
          return undefined
      }
      if (blocked) return undefined
      const replay = expired() ? undefined : await verify(deps, roundId, finding)
      if (!expired()) return replay
      await endExpiredRounds(deps.db, round.repository, now())
      return undefined
    },
  })
  if (!blocked) return settled
  return {
    ...settled,
    filed: settled.filed + blocked.filed,
    duplicate: settled.duplicate + blocked.duplicate,
  }
}
