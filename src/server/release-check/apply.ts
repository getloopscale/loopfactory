import { and, eq, inArray, sql } from 'drizzle-orm'

import { fileOnce } from '../coordinator/file-once'
import type { Database } from '../db'
import {
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
  releaseCheckShot,
} from '../db/schema'
import { redactSecrets } from '../factory/transcript'
import type { CreatedIssue, NewIssue } from '../github/issues-api'
import { FACTORY_LABEL_SPEC } from '../panel/work'

import {
  decideFilings,
  environmentSignature,
  type PreflightFailure,
  decideRound,
  decideVerifications,
  findingSignature,
  nextFindingState,
  roundExpired,
  roundState,
  type ReleaseCheckMode,
  type Filing,
  type FindingEvent,
  type FindingState,
  type RoundDecision,
  type RoundState,
  type Severity,
  type Verification,
} from './decide'
import { isPng, SHOTS_MAX, type Shot } from './evidence'
import { filedBefore, roundFacts, roundProgress, type ReleaseSource, type RoundRead } from './facts'
import { JOURNEYS, type Journey } from './journeys'

/** The only module of release check with side effects. It merges nothing and opens no pull request. */

export type StartedRound = { id: number; tag: string; skipped: string[] }

/**
 * Opens the round a decision asks for, with every journey planned and its oracle copied, in one transaction.
 * Returns nothing when another pass opened a round first: the repository has one round per tag and one
 * running, and the indexes say so, not this function.
 */
export async function startRound(
  db: Database,
  repository: string,
  mode: Exclude<ReleaseCheckMode, 'off'>,
  decision: { action?: 'start'; release: { tag: string; sha: string }; skipped: string[] },
  journeys: readonly Journey[] = JOURNEYS,
): Promise<StartedRound | undefined> {
  return db.transaction(async (tx) => {
    const [round] = await tx
      .insert(releaseCheckRound)
      .values({
        repository,
        tag: decision.release.tag,
        sha: decision.release.sha,
        mode,
        skippedTags: decision.skipped,
      })
      .onConflictDoNothing()
      .returning({ id: releaseCheckRound.id })
    if (!round) return undefined
    await tx
      .insert(releaseCheckJourney)
      .values(journeys.map((j) => ({ roundId: round.id, journey: j.key, oracle: j.oracle })))
    return { id: round.id, tag: decision.release.tag, skipped: decision.skipped }
  })
}

export type ReleaseCheckPass =
  | { started: StartedRound }
  | { started: null; reason: Extract<RoundDecision, { action: 'none' }>['reason'] | 'lost_race' }

/**
 * Ends as `incomplete` the running rounds of the repository that are past `ROUND_LIMIT_MS`: the job that ran
 * them stopped for good. Returns their ids.
 */
export async function endExpiredRounds(db: Database, repository: string, now = new Date()) {
  const running = await db
    .select({ id: releaseCheckRound.id, startedAt: releaseCheckRound.startedAt })
    .from(releaseCheckRound)
    .where(
      and(eq(releaseCheckRound.repository, repository), eq(releaseCheckRound.state, 'running')),
    )
  const expired = running.filter((round) => roundExpired(round.startedAt, now)).map((r) => r.id)
  if (expired.length === 0) return []
  const ended = await db
    .update(releaseCheckRound)
    .set({
      state: 'incomplete',
      endedAt: now,
      reason: 'The round exceeded its six-hour time limit.',
    })
    .where(and(inArray(releaseCheckRound.id, expired), eq(releaseCheckRound.state, 'running')))
    .returning({ id: releaseCheckRound.id })
  return ended.map((round) => round.id)
}

export type BlockDeps = SettleDeps & {
  openIssues: (repository: string) => Promise<{ number: number; body: string }[]>
}

// Persist the block before contacting GitHub. Only the delivery that ended the round may file.
export async function blockRound(
  deps: BlockDeps,
  round: RoundRead,
  failure: PreflightFailure,
): Promise<Settled> {
  const now = deps.now?.() ?? new Date()
  const reason = redactSecrets(`${failure.step}: ${failure.reason}`)
  const ended = await deps.db
    .update(releaseCheckRound)
    .set({ state: 'blocked', endedAt: now, reason })
    .where(and(eq(releaseCheckRound.id, round.id), eq(releaseCheckRound.state, 'running')))
    .returning({ id: releaseCheckRound.id })
  const result: Settled = { state: 'blocked', filed: 0, held: 0, duplicate: 0 }
  const signature = environmentSignature(round.mode, failure.step)
  if (!ended.length || !signature) return result

  const repository = round.repository
  // GitHub may have accepted a POST whose response or local write was lost. Only
  // an exact final line identifies our issue. A failed read must prevent creation.
  const findOpen = async () => {
    const issues = await deps.openIssues(repository)
    return issues.find((issue) => issue.body.trimEnd().split(/\r?\n/).at(-1) === signature)?.number
  }
  let recovered = false
  // Deploy output and panel diagnostics belong on the owner-only board.
  const done = await fileOnce(
    deps.db,
    { repository, signature, now },
    async () => {
      // Check under the claim so fileOnce can save the recovered number as well.
      const existing = await findOpen()
      if (existing !== undefined) {
        recovered = true
        return { number: existing, url: `https://github.com/${repository}/issues/${existing}` }
      }
      await deps.ensureLabels(
        repository,
        RELEASE_CHECK_LABELS.filter((label) => label.name === 'release-check'),
      )
      return deps.openIssue(repository, {
        title: `Release check blocked on staging during ${failure.step}`,
        body: `Staging failed the ${failure.step} preflight for release check round ${round.id}. See the release check board for the diagnostic.

${signature}`,
        labels: ['release-check'],
      })
    },
    (number) => deps.issueClosed(repository, number),
  )
    .then(async (outcome) => {
      // A recent unfinished claim cannot be taken over yet, but its issue may already be visible.
      if ('already' in outcome && outcome.already === null) {
        return { already: (await findOpen()) ?? null }
      }
      return outcome
    })
    .catch(() => undefined)
  const number = done && ('filed' in done ? done.filed.number : done.already)
  const note = number
    ? `Environment issue #${number}.`
    : done
      ? 'Another round is filing the environment issue.'
      : 'Could not file or look up the environment issue.'
  await deps.db
    .update(releaseCheckRound)
    .set({ reason: `${reason} ${note}` })
    .where(eq(releaseCheckRound.id, round.id))
  if (done && 'filed' in done && !recovered) result.filed++
  else if (number) result.duplicate++
  return result
}

/** One pass: end a round past its limit, then read, decide, and open the round when the newest release has none. */
export async function releaseCheckPass(
  db: Database,
  source: ReleaseSource,
  repository: string,
  env: { mode: ReleaseCheckMode; stagingUrl: string | undefined; now?: Date },
): Promise<ReleaseCheckPass> {
  if (env.mode === 'off') return { started: null, reason: 'off' }
  await endExpiredRounds(db, repository, env.now)
  const decision = decideRound(await roundFacts(db, source, repository, env))
  if (decision.action === 'none') return { started: null, reason: decision.reason }
  const sha = await source.commitOf(repository, decision.release.tag)
  const release = { tag: decision.release.tag, sha }
  const started = await startRound(db, repository, env.mode, { ...decision, release })
  return started ? { started } : { started: null, reason: 'lost_race' }
}

type Evidence = Record<string, unknown>[]

/**
 * Keeps the screenshots of one pass and returns the row of each by its file name, for the evidence to name.
 * A file that is not a PNG of the size kept is left out, and so is every one past `SHOTS_MAX`.
 */
export async function keepShots(
  db: Database,
  roundId: number,
  pass: string,
  shots: readonly Shot[],
): Promise<Map<string, number>> {
  const kept = new Map<string, number>()
  for (const shot of shots.filter((s) => isPng(s.png)).slice(0, SHOTS_MAX)) {
    if (kept.has(shot.name)) continue
    const [row] = await db
      .insert(releaseCheckShot)
      .values({ roundId, pass, name: shot.name, png: shot.png })
      .returning({ id: releaseCheckShot.id })
    kept.set(shot.name, row.id)
  }
  return kept
}

/** The bytes of one kept screenshot, or nothing when there is none by that id. */
export async function readShot(db: Database, id: number): Promise<Buffer | undefined> {
  const [row] = await db
    .select({ png: releaseCheckShot.png })
    .from(releaseCheckShot)
    .where(eq(releaseCheckShot.id, id))
  return row?.png
}

/** A journey of a running round starts: `planned` to `running`. Returns whether this call started it. */
export async function startJourney(
  db: Database,
  roundId: number,
  journey: string,
  now = new Date(),
) {
  const moved = await db
    .update(releaseCheckJourney)
    .set({ state: 'running', startedAt: now })
    .where(
      and(
        eq(releaseCheckJourney.roundId, roundId),
        eq(releaseCheckJourney.journey, journey),
        eq(releaseCheckJourney.state, 'planned'),
      ),
    )
    .returning({ id: releaseCheckJourney.id })
  return moved.length === 1
}

/**
 * A journey ends with what the agent saw against its oracle, or as `unknown` when the agent did not say
 * (`passed` undefined). Only one that has not ended takes it.
 */
export async function endJourney(
  db: Database,
  roundId: number,
  journey: string,
  seen: { passed: boolean | undefined; observed: string; evidence?: Evidence },
  now = new Date(),
) {
  const moved = await db
    .update(releaseCheckJourney)
    .set({
      state: seen.passed === undefined ? 'unknown' : seen.passed ? 'passed' : 'failed',
      observed: redactSecrets(seen.observed),
      evidence: seen.evidence ?? [],
      endedAt: now,
    })
    .where(
      and(
        eq(releaseCheckJourney.roundId, roundId),
        eq(releaseCheckJourney.journey, journey),
        inArray(releaseCheckJourney.state, ['planned', 'running']),
      ),
    )
    .returning({ id: releaseCheckJourney.id })
  if (moved.length !== 1) {
    throw new Error(
      `journey ${journey} of release check round ${roundId} does not exist or has ended`,
    )
  }
}

export type NewFinding = {
  /** The journey it was seen in, or the role of the agent that explored. */
  source: string
  title: string
  severity: Severity
  steps: string
  expected: string
  actual: string
  evidence?: Evidence
}

/** Records what one agent saw go wrong, as `found`. What it wrote is kept with secrets redacted. */
export async function reportFinding(db: Database, roundId: number, finding: NewFinding) {
  const [row] = await db
    .insert(releaseCheckFinding)
    .values({
      roundId,
      source: finding.source,
      title: redactSecrets(finding.title),
      severity: finding.severity,
      steps: redactSecrets(finding.steps),
      expected: redactSecrets(finding.expected),
      actual: redactSecrets(finding.actual),
      evidence: finding.evidence ?? [],
      signature: findingSignature(finding.source, finding.title),
    })
    .returning({ id: releaseCheckFinding.id })
  return row.id
}

/**
 * Moves a finding as `nextFindingState` allows, from the state it was read in. Returns false when another
 * pass moved it first, and throws for an event its state does not take.
 */
async function moveFinding(
  db: Database,
  finding: { id: number; state: FindingState },
  event: FindingEvent,
  set: { issueNumber?: number; checkedRoundId?: number } = {},
) {
  const next = nextFindingState(finding.state, event)
  if (!next) {
    throw new Error(
      `release check finding ${finding.id} is ${finding.state} and does not take ${event}`,
    )
  }
  const moved = await db
    .update(releaseCheckFinding)
    .set({ ...set, state: next, updatedAt: sql`now()` })
    .where(
      and(eq(releaseCheckFinding.id, finding.id), eq(releaseCheckFinding.state, finding.state)),
    )
    .returning({ id: releaseCheckFinding.id })
  return moved.length === 1
}

/** The second agent's verdict over a `found` finding, with what it saw added to the evidence. */
export async function recordReproduction(
  db: Database,
  findingId: number,
  verdict: { reproduced: boolean; evidence?: Evidence },
) {
  if (verdict.evidence?.length) {
    await db
      .update(releaseCheckFinding)
      .set({
        evidence: sql`${releaseCheckFinding.evidence} || ${JSON.stringify(verdict.evidence)}::jsonb`,
      })
      .where(and(eq(releaseCheckFinding.id, findingId), eq(releaseCheckFinding.state, 'found')))
  }
  return moveFinding(
    db,
    { id: findingId, state: 'found' },
    verdict.reproduced ? 'reproduced' : 'not_reproduced',
  )
}

export const RELEASE_CHECK_LABELS = [
  {
    name: 'release-check',
    color: '1d76db',
    description: 'Found by a release check round on staging',
  },
  { name: 'bug', color: 'd73a4a', description: "Something isn't working" },
  FACTORY_LABEL_SPEC,
]

export type SettleDeps = {
  db: Database
  now?: () => Date
  /** Whether the issue is closed on GitHub now. */
  issueClosed: (repository: string, issueNumber: number) => Promise<boolean>
  ensureLabels: (repository: string, labels: typeof RELEASE_CHECK_LABELS) => Promise<void>
  openIssue: (repository: string, issue: NewIssue) => Promise<CreatedIssue>
  comment: (repository: string, issueNumber: number, body: string) => Promise<void>
  reopenIssue: (repository: string, issueNumber: number) => Promise<void>
}

type FindingRow = typeof releaseCheckFinding.$inferSelect

/** The issue of a reproduced finding: what a user did, expected and saw, on which release. */
export function findingIssue(round: RoundRead, finding: FindingRow, labels: string[]): NewIssue {
  const evidence = finding.evidence.length
    ? ['```json', JSON.stringify(finding.evidence, null, 2).slice(0, 4000), '```']
    : ['The agents kept none.']
  const body = [
    `**Journey:** \`${finding.source}\``,
    `**Severity:** ${finding.severity}`,
    `**Build under test:** ${round.tag} (\`${round.sha}\`), on staging`,
    '',
    '## Repro',
    '',
    finding.steps,
    '',
    '## Expected',
    '',
    finding.expected,
    '',
    '## Actual',
    '',
    finding.actual,
    '',
    '## Evidence',
    '',
    ...evidence,
    '',
    '---',
    `Found by release check round ${round.id}: one agent saw it through the product's own interface and a second one reproduced it.`,
    'No secrets in the body.',
  ].join('\n')
  return { title: `${finding.source}: ${finding.title}`, body, labels }
}

/** Opens the issue of one finding through `fileOnce`, or names the one its signature already has. */
async function file(
  deps: SettleDeps,
  round: RoundRead,
  finding: FindingRow,
  labels: string[],
  now: Date,
) {
  const claim = { signature: finding.signature, repository: round.repository, now }
  const done = await fileOnce(deps.db, claim, async () => {
    await deps.ensureLabels(
      round.repository,
      RELEASE_CHECK_LABELS.filter((label) => labels.includes(label.name)),
    )
    return deps.openIssue(round.repository, findingIssue(round, finding, labels))
  })
  if ('filed' in done) {
    await moveFinding(deps.db, finding, 'filed', { issueNumber: done.filed.number })
  } else if (done.already !== null) {
    await moveFinding(deps.db, finding, 'duplicate', { issueNumber: done.already })
  }
  // Another pass holds the claim and has not opened the issue yet: the finding waits for the next pass.
}

async function applyFiling(
  deps: SettleDeps,
  round: RoundRead,
  finding: FindingRow,
  filing: Filing,
  now: Date,
) {
  if (filing.action === 'duplicate') {
    await moveFinding(deps.db, finding, 'duplicate', { issueNumber: filing.issueNumber })
  } else if (filing.action === 'hold') {
    await moveFinding(deps.db, finding, 'held')
  } else {
    await file(deps, round, finding, filing.labels, now)
  }
}

const STILL_THERE = (round: RoundRead) =>
  `Release check round ${round.id} reproduced this again on ${round.tag} (\`${round.sha}\`), so it is reopened.`
const GONE = (round: RoundRead) =>
  `Release check round ${round.id} went through this journey on ${round.tag} (\`${round.sha}\`) and no longer saw it.`

/** Says on the issue what the round saw of an older finding, and reopens it when it is back. */
async function applyVerification(
  deps: SettleDeps,
  round: RoundRead,
  finding: FindingRow & { issueClosed: boolean },
  verdict: Verification,
) {
  const moved = await moveFinding(deps.db, finding, verdict.event, { checkedRoundId: round.id })
  if (!moved || finding.issueNumber === null) return
  if (verdict.event === 'gone') {
    await deps.comment(round.repository, finding.issueNumber, GONE(round))
    return
  }
  if (finding.issueClosed) await deps.reopenIssue(round.repository, finding.issueNumber)
  await deps.comment(round.repository, finding.issueNumber, STILL_THERE(round))
}

export type Settled = { state: RoundState; filed: number; held: number; duplicate: number }

/**
 * Decides over what a round found and ends it when nothing is left open: each reproduced finding is filed,
 * named a duplicate or held (`decideFilings`), and in `auto` the findings earlier rounds filed are verified or
 * reopened (`decideVerifications`). A `trial` round writes nothing to GitHub. It may run again: every move is
 * made from the state it was read in.
 */
export async function settleRound(
  deps: SettleDeps,
  roundId: number,
  seen: { explored: boolean; cleanRoles?: string[] },
): Promise<Settled> {
  const { db } = deps
  const now = (deps.now ?? (() => new Date()))()
  const read = await roundProgress(db, roundId)
  const { round } = read
  const reproduced = read.findings.filter((f) => f.state === 'reproduced')
  const before = round.mode === 'auto' ? await filedBefore(deps, round) : []
  const known = new Map(before.filter((b) => b.issueNumber !== null).map((b) => [b.signature, b]))
  const filings = decideFilings(
    round.mode,
    reproduced.map((f) => ({
      id: f.id,
      severity: f.severity,
      signature: f.signature,
      ...(known.has(f.signature) ? { openIssue: known.get(f.signature)!.issueNumber! } : {}),
    })),
    read.findings.filter((f) => f.state === 'filed').length,
  )
  for (const filing of filings) {
    await applyFiling(
      deps,
      round,
      reproduced.find((f) => f.id === filing.id)!,
      filing,
      now,
    )
  }
  const verdicts = decideVerifications(before, {
    reproduced: reproduced.map((f) => f.signature),
    clean: [
      ...read.journeys.filter((j) => j.state === 'passed').map((j) => j.journey),
      ...(seen.cleanRoles ?? []),
    ],
  })
  for (const verdict of verdicts) {
    await applyVerification(
      deps,
      round,
      before.find((b) => b.id === verdict.id)!,
      verdict,
    )
  }
  const after = await roundProgress(db, roundId)
  const state = roundState({
    journeys: after.journeys.map((j) => j.state),
    findings: after.findings.map((f) => f.state),
    explored: seen.explored,
  })
  if (state !== 'running') {
    await db
      .update(releaseCheckRound)
      .set({ state, endedAt: now })
      .where(and(eq(releaseCheckRound.id, roundId), eq(releaseCheckRound.state, 'running')))
  }
  const count = (s: FindingState) => after.findings.filter((f) => f.state === s).length
  return { state, filed: count('filed'), held: count('held'), duplicate: count('duplicate') }
}
