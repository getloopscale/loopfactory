import {
  explorationPrompt,
  journeyPrompt,
  reproducePrompt,
  type Staging,
} from '../agents/prompts/release-check'

import {
  parseExploration,
  parseJourney,
  parseReproduction,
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
import type { PreflightFailure } from './decide'
import { evidenceOf, unnamedShots, type Shot } from './evidence'
import { roundProgress } from './facts'
import { JOURNEYS, type Journey } from './journeys'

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

/** The role exploration findings are filed under. */
export const EXPLORER = 'explorer'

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

// Strip only log labels and the grammatical subject. The whole predicate must affirm intent,
// so a negation, quotation or condition cannot turn an ordinary failure into a skipped check.
function deliberateFailure(line: string) {
  const statement = line
    .replace(/\s+/g, ' ')
    .replace(/^npm (?:err!|error):? /i, '')
    .replace(/^(?:(?:fail(?:ed|ure)?|(?:assertion|runtime|type|value)?error): ?)+/i, '')
    .replace(/[.!]$/, '')
    .replace(/^(?:this|the|it) /i, '')
    .replace(/^(?:release )?(?:check|test|fixture|script) /i, '')
  const predicate = statement.replace(/^(?:is|was|has been|had been) /i, '')
  return (
    /^(?:intentionally|deliberately) fail(?:s|ed|ing)?$/i.test(predicate) ||
    /^fail(?:s|ed|ing)? (?:intentionally|deliberately|on purpose|by design)$/i.test(predicate) ||
    /^(?:an? )?(?:intentional|deliberate) failure$/i.test(predicate) ||
    /^(?:a )?(?:intentionally|deliberately) failing (?:test|check|fixture)$/i.test(predicate) ||
    /^failure (?:is|was|has been|had been) (?:intentional|deliberate)$/i.test(statement) ||
    /^(?:designed|meant|intended|configured|written|built|created) to fail$/i.test(predicate)
  )
}

function allFailedDeliberately(repositories: string[], evidence: SeenEvidence[]) {
  const pending = new Set(repositories.map((name) => 'proof for ' + name.toLowerCase()))
  return (
    pending.size > 0 &&
    evidence.length === pending.size &&
    evidence.every(({ did, saw }) => pending.delete(did.toLowerCase()) && deliberateFailure(saw))
  )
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
    allFailedDeliberately(deps.staging.repositories, answer.evidence)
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

/** Whether the explorer answered: only then may its role vouch for a finding being gone. */
async function explore(deps: RoundDeps, roundId: number, journeys: readonly Journey[]) {
  const run = await deps.agent(explorationPrompt(deps.staging, journeys), EXPLORER)
  const seen = run.ok ? parseExploration(run.answer) : undefined
  if (!seen) return false
  const kept = await keepShots(deps.db, roundId, EXPLORER, run.shots ?? [])
  await report(deps, roundId, EXPLORER, EXPLORER, seen, kept)
  return true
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
    await recordReproduction(deps.db, finding.id, {
      reproduced: verdict?.reproduced ?? false,
      symptom: verdict?.symptom,
      surface: verdict?.surface,
      evidence: [
        ...evidenceOf(by, 'second_pass', [{ did: '', saw: observed, url: '', shot: '' }], kept),
        ...evidenceOf(by, 'second_pass', pieces, kept),
        ...unnamedShots(by, 'second_pass', kept, pieces),
      ],
    })
  }
}

/**
 * Runs what is left of a round and settles it. A journey that already ended is not run again, so a job
 * delivered twice goes on from where the first stopped; one left `running` by a worker that stopped runs again.
 */
export async function runRound(deps: RoundDeps, roundId: number): Promise<Settled> {
  const journeys = deps.journeys ?? JOURNEYS
  const { round, journeys: rows } = await roundProgress(deps.db, roundId)
  if (round.state !== 'running') {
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
  const explored = await explore(deps, roundId, journeys)
  await reproduce(deps, roundId)
  return settleRound(deps, roundId, { explored: true, cleanRoles: explored ? [EXPLORER] : [] })
}
