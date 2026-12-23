import { setTimeout as pause } from 'node:timers/promises'
import { UNFINISHED_CLAIM_MS } from '../coordinator/file-once'
import { ROUND_LIMIT_MS } from './decide'
import {
  explorationPrompt,
  journeyPrompt,
  reproducePrompt,
  type Staging,
} from '../agents/prompts/release-check'

import { parseExploration, parseJourney, parseReproduction, type SeenFinding } from './answer'
import {
  endJourney,
  endRoundUnrun,
  keepShots,
  recordReproduction,
  reportFinding,
  savePass,
  settleRound,
  startJourney,
  type SettleDeps,
  type Settled,
} from './apply'
import { evidenceOf, unnamedShots, type Shot } from './evidence'
import { lastFilingClaim, roundProgress } from './facts'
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

export type RoundDeps = SettleDeps & {
  staging: Staging
  /** One agent pass on staging in a sandbox of its own, with nothing kept from another pass. */
  agent: (prompt: string, label: string) => Promise<AgentRun>
  journeys?: readonly Journey[]
  wait?: (ms: number) => Promise<void>
  /**
   * Moves staging to the round's release and checks that it serves the tag's commit, before any agent (#1143).
   * Returns why it does not, or nothing when it does. A round with no staging check runs as it is.
   */
  preflight?: (round: { tag: string; sha: string }) => Promise<string | undefined>
}

/** The role exploration findings are filed under. */
export const EXPLORER = 'explorer'

const NO_ANSWER = 'The agent did not end with the answer asked for.'

/** The kept screenshots of a pass, by file name. */
type Kept = ReadonlyMap<string, number>

async function report(
  db: RoundDeps['db'],
  roundId: number,
  source: string,
  by: string,
  seen: SeenFinding[],
  kept: Kept,
) {
  for (const { evidence, ...finding } of seen) {
    await reportFinding(db, roundId, {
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

async function runJourney(deps: RoundDeps, roundId: number, journey: Journey) {
  await startJourney(deps.db, roundId, journey.key)
  const by = `journey:${journey.key}`
  const run = await deps.agent(journeyPrompt(deps.staging, journey), by)
  await savePass(deps.db, roundId, async (db) => {
    const kept = await keepShots(db, roundId, by, run.shots ?? [])
    const answer = run.ok ? parseJourney(run.answer) : undefined
    if (!answer) {
      const observed = run.ok ? NO_ANSWER : `The agent did not finish: ${run.reason}`
      await endJourney(db, roundId, journey.key, {
        passed: undefined,
        observed,
        evidence: unnamedShots(by, 'step', kept, []),
      })
      return
    }
    const seen =
      !answer.passed && answer.findings.length === 0
        ? [ofJourney(journey, answer.observed)]
        : answer.findings
    await report(db, roundId, journey.key, by, seen, kept)
    const named = [...answer.evidence, ...answer.findings.flatMap((finding) => finding.evidence)]
    await endJourney(db, roundId, journey.key, {
      passed: answer.passed,
      observed: answer.observed,
      evidence: [
        ...evidenceOf(by, 'step', answer.evidence, kept),
        ...unnamedShots(by, 'step', kept, named),
      ],
    })
  })
}

/** Whether the explorer answered: only then may its role vouch for a finding being gone. */
async function explore(deps: RoundDeps, roundId: number, journeys: readonly Journey[]) {
  const run = await deps.agent(explorationPrompt(deps.staging, journeys), EXPLORER)
  const seen = run.ok ? parseExploration(run.answer) : undefined
  await savePass(
    deps.db,
    roundId,
    async (db) => {
      if (!seen) return
      const kept = await keepShots(db, roundId, EXPLORER, run.shots ?? [])
      await report(db, roundId, EXPLORER, EXPLORER, seen, kept)
    },
    !!seen,
  )
  return !!seen
}

async function reproduce(deps: RoundDeps, roundId: number) {
  const { findings } = await roundProgress(deps.db, roundId)
  for (const finding of findings.filter((f) => f.state === 'found')) {
    const by = `reproduce:${finding.id}`
    const run = await deps.agent(reproducePrompt(deps.staging, finding), by)
    await savePass(deps.db, roundId, async (db) => {
      const kept = await keepShots(db, roundId, by, run.shots ?? [])
      const verdict = run.ok ? parseReproduction(run.answer) : undefined
      const observed = verdict?.observed ?? (run.ok ? NO_ANSWER : run.reason)
      const pieces = verdict?.evidence ?? []
      const saved = await recordReproduction(db, finding.id, {
        reproduced: verdict?.reproduced ?? false,
        evidence: [
          ...evidenceOf(by, 'second_pass', [{ did: '', saw: observed, url: '', shot: '' }], kept),
          ...evidenceOf(by, 'second_pass', pieces, kept),
          ...unnamedShots(by, 'second_pass', kept, pieces),
        ],
      })
      if (!saved) throw new Error(`finding ${finding.id} was already checked`)
    })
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
    throw new Error(`release check round ${roundId} already ended as ${round.state}`)
  }
  const open = new Set(
    rows.filter((j) => j.state === 'planned' || j.state === 'running').map((j) => j.journey),
  )
  // A worker may have stopped during filing. Only agent passes still need staging.
  const needsStaging =
    open.size > 0 || round.explorationAnswered === null || findings.some((f) => f.state === 'found')
  const unrun =
    needsStaging && deps.preflight && (await deps.preflight({ tag: round.tag, sha: round.sha }))
  if (unrun) {
    await endRoundUnrun(deps.db, roundId, unrun, deps.now?.())
    return { state: 'incomplete', filed: 0, held: 0, duplicate: 0 }
  }
  for (const journey of journeys.filter((j) => open.has(j.key))) {
    await runJourney(deps, roundId, journey)
  }
  const explored = round.explorationAnswered ?? (await explore(deps, roundId, journeys))
  await reproduce(deps, roundId)
  // Keep the job lease while a stopped worker's fileOnce claim expires. A
  // restart during this wait resumes here without replaying the agents.
  const seen = { explored: true, cleanRoles: explored ? [EXPLORER] : [] }
  const now = () => (deps.now?.() ?? new Date()).getTime()
  const deadline = round.startedAt.getTime() + ROUND_LIMIT_MS
  let result = await settleRound(deps, roundId, seen)
  while (result.state === 'running') {
    const claim = await lastFilingClaim(deps.db, round)
    const retryAt = claim ? claim.getTime() + UNFINISHED_CLAIM_MS + 1 : now() + 1000
    const wait = Math.min(deadline, retryAt) - now()
    if (wait > 0) await (deps.wait ?? pause)(wait)
    if (now() >= deadline) {
      await endRoundUnrun(
        deps.db,
        roundId,
        'release check timed out during settlement',
        deps.now?.(),
      )
      return { ...result, state: 'incomplete' }
    }
    const current = await roundProgress(deps.db, roundId)
    if (current.round.state !== 'running') return { ...result, state: current.round.state }
    result = await settleRound(deps, roundId, seen)
  }
  return result
}
