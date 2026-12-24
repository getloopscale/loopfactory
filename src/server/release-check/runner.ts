import {
  explorationPrompt,
  journeyPrompt,
  reproducePrompt,
  verificationPrompt,
  type Staging,
} from '../agents/prompts/release-check'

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
  blockRound,
  endJourney,
  keepShots,
  recordReproduction,
  reportFinding,
  settleRound,
  startJourney,
  type BlockDeps,
  type Settled,
} from './apply'
import { EXPLORER, type PreflightFailure } from './decide'
import { evidenceOf, unnamedShots, type Shot } from './evidence'
import { roundProgress, type FiledFinding } from './facts'
import { JOURNEYS, NOT_LISTED, NO_ACCESS_BADGES, type Journey } from './journeys'

/**
 * Runs a round: one agent per journey, one that explores, a second agent over every finding, and
 * then `settleRound`. It decides nothing of its own: what an agent answered is read by `answer.ts`, recorded by
 * `apply.ts` and decided over by `decide.ts`. An agent that did not answer leaves its journey `unknown` and its
 * finding not reproduced, never a guess.
 */

/** What one agent pass ended with: its last words, or why it has none, and the screenshots it kept. */
export type AgentRun =
  { ok: true; answer: string; shots?: Shot[] } | { ok: false; reason: string; shots?: Shot[] }

export type RoundDeps = BlockDeps & {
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
  const run = await deps.agent(journeyPrompt(deps.staging, journey), by)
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
  const run = await deps.agent(explorationPrompt(deps.staging, journeys), EXPLORER)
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

async function reproduce(deps: RoundDeps, roundId: number) {
  const { findings } = await roundProgress(deps.db, roundId)
  for (const finding of findings.filter((f) => f.state === 'found')) {
    const by = `reproduce:${finding.id}`
    const run = await deps.agent(reproducePrompt(deps.staging, finding), by)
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
 * Runs what is left of a round and settles it. A journey that already ended is not run again, so a job
 * delivered twice goes on from where the first stopped; one left `running` by a worker that stopped runs again.
 */
export async function runRound(deps: RoundDeps, roundId: number): Promise<Settled> {
  const journeys = deps.journeys ?? JOURNEYS
  const { round, journeys: rows, findings } = await roundProgress(deps.db, roundId)
  if (round.state !== 'running') {
    // An overlapping delivery can end the round before a late replay records a recurrence.
    // Only finish its pending GitHub writes. Never start another browser on an ended round.
    if (
      round.mode === 'auto' &&
      round.state !== 'blocked' &&
      round.reason === null &&
      findings.some((finding) => finding.state === 'reproduced' && finding.issueNumber !== null)
    )
      return settleRound(deps, roundId, { explored: true })
    throw new Error(`release check round ${roundId} already ended as ${round.state}`)
  }
  // Every delivery checks again: a redelivered job may find staging moved since the first.
  let failure: PreflightFailure | undefined
  try {
    failure = await deps.preflight({ tag: round.tag, sha: round.sha })
  } catch (error) {
    failure = { step: 'preflight', reason: error instanceof Error ? error.message : String(error) }
  }
  if (failure) return blockRound(deps, round, failure)
  const open = new Set(
    rows.filter((j) => j.state === 'planned' || j.state === 'running').map((j) => j.journey),
  )
  for (const journey of journeys.filter((j) => open.has(j.key))) {
    await runJourney(deps, roundId, journey)
  }
  await explore(deps, roundId, journeys)
  await reproduce(deps, roundId)
  return settleRound(deps, roundId, {
    explored: true,
    verify: (finding) => verify(deps, roundId, finding),
  })
}
