import { createHash } from 'node:crypto'
import { and, count, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'

import { fileOnce } from '../coordinator/file-once'
import type { Database } from '../db'
import {
  failureSignature,
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
  releaseCheckShot,
  setting,
  task,
} from '../db/schema'
import { appBotUserId, byFactory, recordFactoryEdit, textWritten } from '../factory/issue-trust'
import { redactSecrets } from '../factory/transcript'
import type { CreatedIssue, NewIssue } from '../github/issues-api'
import { RateLimited } from '../github/rate-limit'
import { GuardBlocked } from '../trust/guard'
import { FACTORY_LABEL_SPEC } from '../panel/work'

import {
  MAX_ISSUES_PER_ROUND,
  decideFilings,
  environmentSignature,
  incompleteReason,
  type PreflightFailure,
  decideRound,
  decideVerifications,
  findingSignature,
  needsReplay,
  nextFindingState,
  roundExpired,
  roundState,
  startedIssues,
  type ReleaseCheckMode,
  type Filing,
  type FindingEvent,
  type FindingState,
  type RoundDecision,
  type RoundState,
  type Severity,
  type Symptom,
  type TestIssue,
} from './decide'
import { isPng, SHOTS_MAX, type Shot } from './evidence'
import {
  FILED_STATES,
  QUOTA_PAUSE_KEY,
  filedBefore,
  readQuotaPause,
  roundFacts,
  roundProgress,
  type FiledFinding,
  type ReleaseSource,
  type RoundRead,
} from './facts'
import { JOURNEYS, type Journey } from './journeys'

/** The only module of release check with side effects. It merges nothing and opens no pull request. */

export type StartedRound = { id: number; tag: string; skipped: string[] }

/**
 * Opens the round a decision asks for, with every journey planned and its oracle copied, in one transaction.
 * The indexes allow one non-blocked round per tag and one running round per repository.
 * A paused attempt ends in the same transaction, so it needs no queued job.
 */
export async function startRound(
  db: Database,
  repository: string,
  mode: Exclude<ReleaseCheckMode, 'off'>,
  decision: {
    action?: 'start'
    release: { tag: string; sha: string }
    skipped: string[]
    pauseReason?: string
    previousBlocks?: number
  },
  journeys: readonly Journey[] = JOURNEYS,
): Promise<StartedRound | undefined> {
  return db.transaction(async (tx) => {
    // A blocked attempt leaves both unique indexes before commit. Serialize opens for this
    // tag and reject decisions made before another attempt appeared, even if it already ended.
    const tag = decision.release.tag
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${repository + ':' + tag}, 1524))`,
    )
    const [history] = await tx
      .select({ attempts: count() })
      .from(releaseCheckRound)
      .where(and(eq(releaseCheckRound.repository, repository), eq(releaseCheckRound.tag, tag)))
    if (history.attempts !== (decision.previousBlocks ?? 0)) return undefined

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
    if (decision.pauseReason !== undefined) {
      await tx
        .update(releaseCheckRound)
        .set({
          state: 'blocked',
          endedAt: sql`now()`,
          reason: redactSecrets(decision.pauseReason),
        })
        .where(eq(releaseCheckRound.id, round.id))
    }
    return { id: round.id, tag: decision.release.tag, skipped: decision.skipped }
  })
}

export type ReleaseCheckPass =
  | { started: StartedRound }
  | { started: null; reason: Extract<RoundDecision, { action: 'none' }>['reason'] | 'lost_race' }

const TIMEOUT_REASON = 'The round exceeded its six-hour time limit.'

/**
 * Ends browser work for rounds past `ROUND_LIMIT_MS` and returns their ids. A redelivered job can
 * still settle reproduced findings without reopening the round.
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
      reason: TIMEOUT_REASON,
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
  const reason = redactSecrets(
    failure.step === 'provider' ? failure.reason : `${failure.step}: ${failure.reason}`,
  )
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

/**
 * Ends a running round stopped by its agents' quota (#1558) as `blocked`, not `incomplete`: what the agents could
 * not finish is no result. The journey the stop cut short goes back to `planned`, and the wait is kept until
 * `until`, so the next pass opens a round for the same tag only once the quota is back. One transaction.
 */
export async function stopForQuota(
  db: Database,
  round: { id: number; tag: string },
  stop: { journey?: string; message: string; until: Date },
  now = new Date(),
): Promise<Settled> {
  const reason = redactSecrets(
    `The agents' quota ran out: ${stop.message}. The round opens again for ${round.tag} after ${stop.until.toISOString()}.`,
  )
  await db.transaction(async (tx) => {
    const ended = await tx
      .update(releaseCheckRound)
      .set({ state: 'blocked', endedAt: now, reason })
      .where(and(eq(releaseCheckRound.id, round.id), eq(releaseCheckRound.state, 'running')))
      .returning({ id: releaseCheckRound.id })
    if (!ended.length) return
    if (stop.journey !== undefined) {
      await tx
        .update(releaseCheckJourney)
        .set({ state: 'planned', startedAt: null })
        .where(
          and(
            eq(releaseCheckJourney.roundId, round.id),
            eq(releaseCheckJourney.journey, stop.journey),
            eq(releaseCheckJourney.state, 'running'),
          ),
        )
    }
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${QUOTA_PAUSE_KEY}))`)
    const previous = await readQuotaPause(tx as unknown as Database)
    // A stop never shortens a wait in force.
    const previousEnd = previous ? Date.parse(previous.until) : Number.NaN
    const until = previousEnd > stop.until.getTime() ? previous!.until : stop.until.toISOString()
    const value = JSON.stringify({
      until,
      since: previous && previousEnd > now.getTime() ? previous.since : now.toISOString(),
      reason: redactSecrets(stop.message).slice(0, 300),
    })
    await tx
      .insert(setting)
      .values({ key: QUOTA_PAUSE_KEY, value, updatedAt: now })
      .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
  })
  return { state: 'blocked', filed: 0, held: 0, duplicate: 0 }
}

/** What closing the issues a round started reads and writes on its test repositories. */
export type CleanupDeps = {
  now?: () => Date
  /** Every issue of a test repository updated since a time, open or closed, with its labels and creation time. */
  testIssuesSince: (repository: string, since: Date) => Promise<TestIssue[]>
  closeIssue: (repository: string, issueNumber: number) => Promise<void>
}

/**
 * Closes, once a round has ended in any state, the `factory` issues its journeys and canary opened on the test
 * repositories and left open (`startedIssues`, #1927), so staging cancels their tasks through `ingest/withdraw.ts`
 * instead of keeping them waiting on a question. Done in `trial` too: these are the round's own test issues, not
 * findings. A GitHub error is logged and changes nothing of the round's result; the other issues are still tried.
 */
export async function closeStartedIssues(
  deps: CleanupDeps,
  round: { id: number; startedAt: Date },
  repositories: readonly string[],
): Promise<{ closed: string[]; failed: string[] }> {
  const until = deps.now?.() ?? new Date()
  const closed: string[] = []
  const failed: string[] = []
  for (const repository of repositories) {
    let numbers: readonly number[]
    try {
      numbers = startedIssues(
        await deps.testIssuesSince(repository, round.startedAt),
        round.startedAt,
        until,
      )
    } catch (error) {
      failed.push(`${repository}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    for (const number of numbers) {
      try {
        await deps.closeIssue(repository, number)
        closed.push(`${repository}#${number}`)
      } catch (error) {
        failed.push(
          `${repository}#${number}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }
  if (closed.length || failed.length) {
    console.log(
      JSON.stringify({
        event: 'release_check_started_issues_closed',
        round: round.id,
        closed,
        failed,
      }),
    )
  }
  return { closed, failed }
}

/** One pass: end a round past its limit, then read, decide, and open the round when the newest release has none. */
export async function releaseCheckPass(
  db: Database,
  source: ReleaseSource,
  repository: string,
  env: {
    mode: ReleaseCheckMode
    stagingUrl: string | undefined
    now?: Date
    /** Closes what a round this pass ends as `incomplete` started on these test repositories (#1927). */
    cleanup?: CleanupDeps & { repositories: readonly string[] }
  },
): Promise<ReleaseCheckPass> {
  if (env.mode === 'off') return { started: null, reason: 'off' }
  const expired = await endExpiredRounds(db, repository, env.now)
  if (env.cleanup && expired.length) {
    const rounds = await db
      .select({ id: releaseCheckRound.id, startedAt: releaseCheckRound.startedAt })
      .from(releaseCheckRound)
      .where(inArray(releaseCheckRound.id, expired))
    for (const round of rounds)
      await closeStartedIssues(env.cleanup, round, env.cleanup.repositories)
  }
  const facts = await roundFacts(db, source, repository, env)
  const decision = decideRound(facts)
  if (decision.action === 'none') return { started: null, reason: decision.reason }
  const sha = await source.commitOf(repository, decision.release.tag)
  const release = { tag: decision.release.tag, sha }
  const previousBlocks = facts.blocked.filter((tag) => tag === release.tag).length
  const started = await startRound(db, repository, env.mode, {
    ...decision,
    release,
    previousBlocks,
  })
  if (started && decision.pauseReason !== undefined)
    return { started: null, reason: 'provider_paused' }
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
      // The reproducing agent supplies the classification before this can be filed.
      signature: findingSignature(finding.source, 'other', 'unknown'),
    })
    .returning({ id: releaseCheckFinding.id, source: releaseCheckFinding.source })
  return row
}

/**
 * Moves a finding as `nextFindingState` allows, from the state it was read in. Returns false when another
 * pass moved it first, and throws for an event its state does not take.
 */
async function moveFinding(
  db: Database,
  finding: { id: number; state: FindingState },
  event: FindingEvent,
  set: {
    issueNumber?: number
    commentSuppressed?: boolean
    checkedRoundId?: number
    signature?: string
    evidence?: SQL
    refusedPolicy?: string
    refusedReason?: string
  } = {},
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
      and(
        eq(releaseCheckFinding.id, finding.id),
        // All creator states accept the same reopen. An earlier verification can
        // change the state during the GitHub read without invalidating this verdict.
        event === 'still_there'
          ? inArray(releaseCheckFinding.state, FILED_STATES)
          : eq(releaseCheckFinding.state, finding.state),
        // An interrupted round may resume after a newer round checked this same issue.
        set.checkedRoundId !== undefined && event === 'still_there' && finding.state === 'verified'
          ? sql`coalesce(${releaseCheckFinding.checkedRoundId}, 0) <= ${set.checkedRoundId}`
          : set.checkedRoundId !== undefined
            ? sql`coalesce(${releaseCheckFinding.checkedRoundId}, 0) < ${set.checkedRoundId}`
            : undefined,
      ),
    )
    .returning({ id: releaseCheckFinding.id })
  return moved.length === 1
}

/** The second agent's verdict over a `found` finding, with what it saw added to the evidence. */
export async function recordReproduction(
  db: Database,
  finding: { id: number; source: string },
  verdict: { reproduced: boolean; symptom?: Symptom; surface?: string; evidence?: Evidence },
) {
  const surface = redactSecrets(verdict.surface ?? 'unknown')
  // Keep the route first so the shared issue and comment report retains it when evidence is cut.
  const route = verdict.reproduced && surface !== 'unknown' ? [{ surface }] : []
  return moveFinding(
    db,
    { id: finding.id, state: 'found' },
    verdict.reproduced ? 'reproduced' : 'not_reproduced',
    {
      signature: findingSignature(finding.source, verdict.symptom ?? 'other', surface),
      evidence: sql`${JSON.stringify(route)}::jsonb || ${releaseCheckFinding.evidence} || ${JSON.stringify(verdict.evidence ?? [])}::jsonb`,
    },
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
  botUserId?: number
  issuesSince: (
    repository: string,
    since: Date,
  ) => Promise<{ number: number; body: string; authorId?: number }[]>
  db: Database
  now?: () => Date
  contains: (repository: string, descendant: string, ancestor: string) => Promise<boolean>
  /** Whether the issue is closed on GitHub now. */
  issueClosed: (repository: string, issueNumber: number) => Promise<boolean>
  ensureLabels: (repository: string, labels: typeof RELEASE_CHECK_LABELS) => Promise<void>
  openIssue: (repository: string, issue: NewIssue) => Promise<CreatedIssue>
  readIssue: (repository: string, number: number) => Promise<{ title: string; body: string }>
  updateIssue: (repository: string, number: number, body: string) => Promise<void>
  updateComment: (repository: string, number: number, id: string, body: string) => Promise<void>
  findComment: (
    repository: string,
    issueNumber: number,
    marker: string,
    since: Date,
  ) => Promise<{ id: string; body: string } | undefined>
  comment: (repository: string, issueNumber: number, body: string) => Promise<void>
  reopenIssue: (repository: string, issueNumber: number) => Promise<void>
}

type FindingRow = typeof releaseCheckFinding.$inferSelect

/** Keep all journey names even when the evidence has to be shortened. */
function journeysOf(group: FindingRow[]) {
  return [...new Set(group.map((f) => f.source))].map((source) => `\`${source}\``).join(', ')
}

function evidenceOfGroup(group: FindingRow[]) {
  const limit = Math.floor(4000 / group.length)
  return group
    .map((f) => {
      const details = JSON.stringify(
        { journey: f.source, evidence: f.evidence, actual: f.actual },
        null,
        2,
      )
      return details.slice(0, limit)
    })
    .join('\n')
}

const REPORT_START = '<!-- release-check-evidence -->'
const REPORT_END = '<!-- /release-check-evidence -->'

function report(group: FindingRow[]) {
  return [
    REPORT_START,
    `**Journeys:** ${journeysOf(group)}`,
    '',
    '## Evidence',
    '',
    '```',
    evidenceOfGroup(group),
    '```',
    REPORT_END,
  ].join('\n')
}

/** Preserve changes outside the generated evidence, including any scope added to the issue. */
function refreshReport(body: string, group: FindingRow[]) {
  const start = body.indexOf(REPORT_START)
  const end = body.indexOf(REPORT_END, start)
  if (start < 0 || end < 0) return body + '\n\n' + report(group)
  return body.slice(0, start) + report(group) + body.slice(end + REPORT_END.length)
}

async function refreshIssue(
  db: Database,
  deps: SettleDeps,
  round: RoundRead,
  number: number,
  group: FindingRow[],
) {
  const issue = await deps.readIssue(round.repository, number)
  const body = refreshReport(issue.body, group)
  if (body === issue.body) return
  const [owner] = await db
    .select({ id: task.id })
    .from(task)
    .where(and(eq(task.repository, round.repository), eq(task.issueNumber, number)))
  await deps.updateIssue(round.repository, number, body)
  if (owner) await recordFactoryEdit(db, owner.id, issue, textWritten(issue, body))
}

type FilingOwners = Map<string, { roundId: number; number: number }>

const filingMarker = (round: Pick<RoundRead, 'id'>, signature: string) =>
  `<!-- release-check-filing:${round.id}:${createHash('sha256').update(signature).digest('hex')} -->`

/** Recover an accepted create whose response or local transaction was lost before allocating slots. */
async function recoverFilings(
  deps: SettleDeps,
  round: RoundRead,
  pending: FindingRow[],
  now: Date,
) {
  // Claims are shared by repository. A stopped round may still own a create when its
  // successor sees the same symptom, or resume after its successor has already filed it.
  const owners: FilingOwners = new Map()
  if (!pending.length) return owners
  const related = await deps.db
    .select({
      id: releaseCheckRound.id,
      startedAt: releaseCheckRound.startedAt,
      signature: releaseCheckFinding.signature,
      number: releaseCheckFinding.issueNumber,
    })
    .from(releaseCheckFinding)
    .innerJoin(releaseCheckRound, eq(releaseCheckRound.id, releaseCheckFinding.roundId))
    .where(
      and(
        eq(releaseCheckRound.repository, round.repository),
        eq(releaseCheckRound.mode, 'auto'),
        inArray(
          releaseCheckFinding.signature,
          pending.map((f) => f.signature),
        ),
        inArray(releaseCheckFinding.state, ['reproduced', ...FILED_STATES]),
      ),
    )
  const markers = new Map<string, { id: number; signature: string }>()
  let since = round.startedAt
  for (const row of related) {
    if (row.number !== null) owners.set(row.signature, { roundId: row.id, number: row.number })
    else {
      markers.set(filingMarker(row, row.signature), row)
      if (row.startedAt < since) since = row.startedAt
    }
  }
  for (const issue of await deps.issuesSince(round.repository, since)) {
    // The scheduler and coordinator can append sections before a lost create is reconciled.
    const marker = issue.body
      .trimEnd()
      .split(/\r?\n/)
      .find((line) => markers.has(line))
    if (!marker) continue
    const origin = markers.get(marker)
    if (!origin) continue
    const { signature } = origin
    const bot = deps.botUserId ?? appBotUserId()
    if (bot === undefined || issue.authorId === undefined)
      throw new Error('Cannot verify the author of a recovered release check issue')
    if (!byFactory(issue.authorId, bot)) continue
    if (owners.has(signature)) continue
    owners.set(signature, { roundId: origin.id, number: issue.number })
    // Save the recovered number on the originating reproduction with the shared claim.
    // Its own delivery still has to settle the group, even if someone edits the issue.
    await deps.db.transaction(async (tx) => {
      const recovered = await tx
        .insert(failureSignature)
        .values({
          repository: round.repository,
          signature,
          issueNumber: issue.number,
          filedAt: now,
        })
        .onConflictDoUpdate({
          target: [failureSignature.repository, failureSignature.signature],
          // fileOnce may already have saved this number before its worker stopped.
          // Keep the claim time and link the creator even in that case.
          set: { issueNumber: issue.number },
          setWhere: or(
            isNull(failureSignature.issueNumber),
            eq(failureSignature.issueNumber, issue.number),
          ),
        })
        .returning({ id: failureSignature.id })
      if (recovered.length)
        await tx
          .update(releaseCheckFinding)
          .set({ issueNumber: issue.number })
          .where(
            and(
              eq(releaseCheckFinding.roundId, origin.id),
              eq(releaseCheckFinding.signature, signature),
              eq(releaseCheckFinding.state, 'reproduced'),
              isNull(releaseCheckFinding.issueNumber),
            ),
          )
    })
  }
  return owners
}

/** The most severe reproduction, with evidence from every matching finding. */
export function findingIssue(round: RoundRead, group: FindingRow[], labels: string[]): NewIssue {
  const [finding] = group
  const body = [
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
    report(group),
    '',
    '---',
    `Found by release check round ${round.id}: one agent saw it through the product's own interface and a second one reproduced it.`,
    'No secrets in the body.',
    filingMarker(round, finding.signature),
  ].join('\n')
  return { title: `${finding.source}: ${finding.title}`, body, labels }
}

/** Serialize decisions for a round without blocking new findings referencing it. */
async function lockRound(db: Database, roundId: number) {
  const [round] = await db
    .select({
      state: releaseCheckRound.state,
      reason: releaseCheckRound.reason,
      startedAt: releaseCheckRound.startedAt,
    })
    .from(releaseCheckRound)
    .where(eq(releaseCheckRound.id, roundId))
    .for('no key update')
  return round
}

/** fileOnce commits before the finding transaction. Include those claims in both lookup and quota. */
async function filingHistory(db: Database, round: RoundRead, owners: FilingOwners) {
  const signatures = db
    .select({ signature: releaseCheckFinding.signature })
    .from(releaseCheckFinding)
    .where(eq(releaseCheckFinding.roundId, round.id))
  // Read the claim and its possible creators in one snapshot, including a creator
  // that finished while the GitHub marker lookup was in flight.
  const rows = await db
    .select({
      roundId: releaseCheckFinding.roundId,
      signature: releaseCheckFinding.signature,
      state: releaseCheckFinding.state,
      issueNumber: releaseCheckFinding.issueNumber,
      claim: failureSignature.issueNumber,
    })
    .from(releaseCheckFinding)
    .innerJoin(releaseCheckRound, eq(releaseCheckRound.id, releaseCheckFinding.roundId))
    .leftJoin(
      failureSignature,
      and(
        eq(failureSignature.repository, round.repository),
        eq(failureSignature.signature, releaseCheckFinding.signature),
      ),
    )
    .where(
      and(
        eq(releaseCheckRound.repository, round.repository),
        eq(releaseCheckRound.mode, 'auto'),
        inArray(releaseCheckFinding.signature, signatures),
        inArray(releaseCheckFinding.state, ['reproduced', 'duplicate', ...FILED_STATES]),
      ),
    )
  const other = new Set<string>()
  for (const row of rows) {
    if (row.roundId !== round.id) other.add(row.signature)
    if (
      row.issueNumber !== null &&
      (FILED_STATES.includes(row.state) ||
        (row.state === 'reproduced' && !owners.has(row.signature)))
    )
      owners.set(row.signature, { roundId: row.roundId, number: row.issueNumber })
  }
  const filed = new Set<string>()
  const reserved = new Set<string>()
  const issues = new Map<string, number>()
  for (const row of rows) {
    if (row.roundId !== round.id) continue
    const linked = owners.get(row.signature)
    const number = row.issueNumber ?? row.claim ?? linked?.number
    if (number == null) continue
    issues.set(row.signature, number)
    // An older claim without a creator link or marker may belong to either
    // round. Keep its slot even after linking the recurrence as a duplicate.
    if (!linked && other.has(row.signature)) reserved.add(row.signature)
    else if (
      FILED_STATES.includes(row.state) ||
      (row.state === 'reproduced' && (!linked || linked.roundId === round.id))
    )
      filed.add(row.signature)
  }
  return { filed, issues, used: filed.size + reserved.size }
}

async function signatureFindings(db: Database, roundId: number, signature: string) {
  const round = await lockRound(db, roundId)
  const rows = await db
    .select()
    .from(releaseCheckFinding)
    .where(
      and(
        eq(releaseCheckFinding.roundId, roundId),
        eq(releaseCheckFinding.signature, signature),
        inArray(releaseCheckFinding.state, ['reproduced', ...FILED_STATES, 'duplicate']),
      ),
    )
    .orderBy(releaseCheckFinding.id)
  return { round, rows }
}

async function filingMembers(db: Database, roundId: number, signature: string, deps: SettleDeps) {
  // A block or timeout can win the lock after the filing decision.
  const { round, rows } = await signatureFindings(db, roundId, signature)
  return rows.filter((f) => f.state !== 'reproduced' || pendingFiling(round, f, deps))
}

// Lock the round first, then read the original again after any competing replay committed.
async function originalFinding(db: Database, id: number) {
  const [original] = await db
    .select()
    .from(releaseCheckFinding)
    .where(eq(releaseCheckFinding.id, id))
    .for('update')
  return original
}

async function containsFix(deps: SettleDeps, round: RoundRead, mergedSha: string) {
  try {
    return await deps.contains(round.repository, round.sha, mergedSha)
  } catch (error) {
    if (error instanceof RateLimited) throw error
    // An unreadable comparison proves nothing. Try this finding on a later release.
    return false
  }
}

// A recovered claim can come from a newer round, outside filedBefore.
async function duplicateComment(
  db: Database,
  deps: SettleDeps,
  round: RoundRead,
  signature: string,
  issueNumber: number,
  previous: FiledFinding | undefined,
  reopen: boolean,
) {
  const known = previous?.issueNumber === issueNumber
  if (known && previous.issueClosed && !reopen) return undefined

  // GitHub may have accepted the comment even when the transaction never committed.
  const key = createHash('sha256')
    .update(JSON.stringify([round.repository, round.id, signature]))
    .digest('hex')
  const marker = `<!-- release-check:${key} -->`
  const posted = await deps.findComment(
    round.repository,
    issueNumber,
    marker,
    new Date(round.startedAt.getTime() - 60_000),
  )
  // Check the resolved issue after lookup in case it closed while we were reading.
  if (!(known && reopen) && (await deps.issueClosed(round.repository, issueNumber))) {
    const [fix] = await db
      .select({ mergedSha: task.mergedSha })
      .from(task)
      .where(and(eq(task.repository, round.repository), eq(task.issueNumber, issueNumber)))
    if (!fix?.mergedSha || !(await containsFix(deps, round, fix.mergedSha))) return undefined
  }
  return { marker, posted }
}

class ReplayExpired extends Error {}

/** Settle a signature together so a retry cannot leave some findings behind. */
async function applyFiling(
  deps: SettleDeps,
  round: RoundRead,
  group: FindingRow[],
  filing: Filing,
  now: Date,
  previousFinding: FiledFinding | undefined,
  reopen: boolean,
  filedThisRound: boolean,
) {
  const [finding] = group
  let issueNumber: number | undefined
  let filed = false
  if (filing.action === 'file') {
    // A competing delivery may have used the last slot since decideFilings. Keep fileOnce's
    // durable claim on its own connection so a rollback of the round lock cannot undo it.
    const result = await deps.db.transaction(async (tx) => {
      await lockRound(tx, round.id)
      // Different rounds lock different rows. Serialize the last lookup and create for
      // their shared signature even if fileOnce gives back a claim after a lost response.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${round.repository + ':' + finding.signature}, 1306))`,
      )
      // Another delivery may have lost the create response while this one waited for the lock.
      // Recover every pending signature before allocating the next slot, even a lower priority one.
      const pending = await tx
        .select()
        .from(releaseCheckFinding)
        .where(
          and(
            eq(releaseCheckFinding.roundId, round.id),
            eq(releaseCheckFinding.state, 'reproduced'),
          ),
        )
      const owners = await recoverFilings(deps, round, pending, now)
      const history = await filingHistory(tx, round, owners)
      const existing = history.issues.get(finding.signature)
      if (existing !== undefined)
        return { number: existing, recovered: history.filed.has(finding.signature) }
      if (history.used >= MAX_ISSUES_PER_ROUND) return { number: undefined, recovered: false }
      const claim = { signature: finding.signature, repository: round.repository, now }
      const done = await fileOnce(deps.db, claim, async () => {
        await deps.ensureLabels(
          round.repository,
          RELEASE_CHECK_LABELS.filter((label) => filing.labels.includes(label.name)),
        )
        const issue = await deps.openIssue(
          round.repository,
          findingIssue(round, group, filing.labels),
        )
        // Save the creator before fileOnce publishes the issue number to other rounds.
        // This write survives interruption or rollback of the outer round transaction.
        await deps.db
          .update(releaseCheckFinding)
          .set({ issueNumber: issue.number })
          .where(
            and(
              eq(releaseCheckFinding.id, finding.id),
              eq(releaseCheckFinding.state, 'reproduced'),
            ),
          )
        return issue
      })
      if ('filed' in done) return { number: done.filed.number, created: true }
      if (done.already === null) return undefined
      const refreshed = await recoverFilings(deps, round, pending, now)
      const latest = await filingHistory(tx, round, refreshed)
      return { number: done.already, recovered: latest.filed.has(finding.signature) }
    })
    if (!result) return
    issueNumber = result.number
    filed = 'created' in result && result.created === true
    filedThisRound = 'recovered' in result && result.recovered === true
  } else if (filing.action === 'duplicate') {
    issueNumber = filing.issueNumber
  }

  // Commit a successful reopen independently. If its comment fails, only the comment needs a retry.
  if (
    filing.action === 'duplicate' &&
    previousFinding?.issueNumber === filing.issueNumber &&
    reopen
  ) {
    await deps.db.transaction(async (tx) => {
      const current = await filingMembers(tx, round.id, finding.signature, deps)
      if (!current.length || current.some((member) => member.state !== 'reproduced')) return
      const original = await originalFinding(tx, previousFinding.id)
      if (!original || !nextFindingState(original.state, 'still_there')) return
      // Another replay may have taken minutes since we last saw this issue closed.
      // An open issue still gets the duplicate evidence below.
      if (
        current.some(fromReplay) &&
        !(await deps.issueClosed(round.repository, filing.issueNumber))
      )
        return
      if (!current.some((member) => pendingFiling(round, member, deps))) return
      const moved = await moveFinding(tx, original, 'still_there', { checkedRoundId: round.id })
      if (moved) await deps.reopenIssue(round.repository, filing.issueNumber)
    })
  }

  await deps.db.transaction(async (tx) => {
    // Another delivery may have opened a report for more findings than our snapshot contains.
    // Read both pending and settled members under the same lock before replacing any evidence.
    const current = await filingMembers(tx, round.id, finding.signature, deps)
    const previous = current.filter((member) => member.state !== 'reproduced')
    const pending = current.filter((member) => member.state === 'reproduced')
    if (!pending.length) return
    // A hold decided before a competing claim completed must still link its findings.
    if (issueNumber === undefined && round.mode === 'auto') {
      const history = await filingHistory(
        tx,
        round,
        await recoverFilings(deps, round, pending, now),
      )
      issueNumber = history.issues.get(finding.signature)
      filedThisRound = history.filed.has(finding.signature)
    }
    const ownIssue = filed || filedThisRound || previous.some((f) => FILED_STATES.includes(f.state))
    const duplicateIssue = round.mode === 'auto' && !ownIssue ? issueNumber : undefined
    const comment =
      duplicateIssue !== undefined
        ? await duplicateComment(
            tx,
            deps,
            round,
            finding.signature,
            duplicateIssue,
            previousFinding,
            reopen,
          )
        : undefined
    // The GitHub reads can outlast the round. Leave an expired replay pending.
    if (duplicateIssue !== undefined && pending.some(fromReplay) && !allowsReplay(round, deps))
      throw new ReplayExpired()
    const commentSuppressed = duplicateIssue !== undefined && !comment
    const members = [...previous]
    // Keep the decision's most severe finding first when it still needs to be filed.
    pending.sort((a, b) => Number(b.id === finding.id) - Number(a.id === finding.id))
    for (const member of pending) {
      const event =
        issueNumber === undefined
          ? 'held'
          : !members.length && (filed || filedThisRound)
            ? 'filed'
            : 'duplicate'
      if (await moveFinding(tx, member, event, { issueNumber, commentSuppressed }))
        members.push(member)
    }
    if (members.length === previous.length || issueNumber === undefined || round.mode !== 'auto')
      return
    if (ownIssue) {
      if (filed && members.every((member) => group.some((original) => original.id === member.id)))
        return
      await refreshIssue(tx, deps, round, issueNumber, members)
      return
    }
    if (!comment) return
    const { marker, posted } = comment
    const heading = `Release check round ${round.id} reproduced this again on ${round.tag} (\`${round.sha}\`).`
    if (posted) {
      const body = posted.body.includes(REPORT_START)
        ? refreshReport(posted.body, members)
        : [heading, report(members), marker].join('\n')
      if (body !== posted.body)
        await deps.updateComment(round.repository, issueNumber, posted.id, body)
      return
    }
    if (previous.some((member) => !member.commentSuppressed))
      throw new Error(
        `Cannot find the release check comment for round ${round.id} on #${issueNumber}`,
      )
    await deps.comment(round.repository, issueNumber, [heading, report(members), marker].join('\n'))
  })
}

type Replay = (finding: FiledFinding) => Promise<
  | {
      result: 'expected' | 'reproduced'
      observed: string
      evidence: Evidence
    }
  | undefined
>

/** Keep a recurrence in this round so the normal reopen and comment retries apply to it. */
async function recordRecurrence(
  deps: SettleDeps,
  roundId: number,
  finding: FiledFinding,
  observed: string,
  evidence: Evidence,
) {
  await deps.db.transaction(async (tx) => {
    const { round, rows } = await signatureFindings(tx, roundId, finding.signature)
    if (rows.length || !allowsReplay(round, deps)) return
    const { source, title, severity, steps, expected } = finding
    const row = await reportFinding(tx, roundId, {
      source,
      title,
      severity,
      steps,
      expected,
      actual: observed,
      evidence,
    })
    await moveFinding(tx, { id: row.id, state: 'found' }, 'reproduced', {
      signature: finding.signature,
      issueNumber: finding.issueNumber!,
    })
  })
}

const fromReplay = (finding: FindingRow) =>
  finding.evidence.some((piece) => typeof piece.by === 'string' && piece.by.startsWith('verify:'))

type ReplayRound = Pick<RoundRead, 'state' | 'reason' | 'startedAt'>

export function allowsReplay(round: ReplayRound, deps: SettleDeps) {
  return (
    round.reason !== TIMEOUT_REASON &&
    round.state !== 'blocked' &&
    !roundExpired(round.startedAt, deps.now?.() ?? new Date())
  )
}

/**
 * The trust layer's guard refused the issue or the comment of a signature (#2019). Waiting does not change a policy,
 * so its pending findings are `held` with the policy and the guard's reason, for the owner to read on the board, and
 * the round settles with the rest filed. Nothing was posted. A later round that reproduces it files it again.
 */
async function holdRefused(
  deps: SettleDeps,
  roundId: number,
  signature: string,
  refusal: GuardBlocked,
) {
  await deps.db.transaction(async (tx) => {
    const pending = (await filingMembers(tx, roundId, signature, deps)).filter(
      (member) => member.state === 'reproduced',
    )
    for (const member of pending)
      await moveFinding(tx, member, 'held', {
        refusedPolicy: refusal.policy,
        refusedReason: redactSecrets(refusal.reason),
      })
  })
}

export function pendingFiling(round: ReplayRound, finding: FindingRow, deps: SettleDeps) {
  return finding.state === 'reproduced' && (!fromReplay(finding) || allowsReplay(round, deps))
}

const reproducedSignatures = (findings: FindingRow[]) =>
  findings
    .filter(
      (f) => f.state === 'reproduced' || f.state === 'duplicate' || FILED_STATES.includes(f.state),
    )
    .map((f) => f.signature)

async function checkFixes(
  deps: SettleDeps,
  round: RoundRead,
  before: FiledFinding[],
  signatures: string[],
  verify?: Replay,
) {
  const contained = new Set<number>()
  const passed = new Map<number, Evidence>()
  for (const finding of before) {
    if (!finding.issueClosed || !finding.mergedSha) continue
    // A journey can reproduce the signature without a dedicated replay, including on redelivery.
    const reproduced = signatures.includes(finding.signature)
    if (!reproduced && (!verify || !needsReplay(finding, signatures) || !finding.steps.trim()))
      continue
    if (!(await containsFix(deps, round, finding.mergedSha))) continue
    contained.add(finding.id)
    if (reproduced || !verify) continue
    if (
      finding.issueNumber === null ||
      !(await deps.issueClosed(round.repository, finding.issueNumber))
    )
      continue
    const replay = await verify(finding)
    if (replay?.result === 'expected') passed.set(finding.id, replay.evidence)
    if (replay?.result === 'reproduced') {
      if (!(await deps.issueClosed(round.repository, finding.issueNumber))) continue
      await recordRecurrence(deps, round.id, finding, replay.observed, replay.evidence)
      signatures.push(finding.signature)
    }
  }
  return { contained, passed }
}

const GONE = (round: RoundRead) =>
  `Release check round ${round.id} repeated the reported steps on ${round.tag} (\`${round.sha}\`) and saw the expected result.`

export type Settled = { state: RoundState; filed: number; held: number; duplicate: number }

export function filingTotals(findings: FindingRow[]) {
  const count = (s: FindingState) => findings.filter((f) => f.state === s).length
  return {
    filed: findings.filter((f) => FILED_STATES.includes(f.state)).length,
    held: count('held'),
    duplicate: count('duplicate'),
  }
}

/**
 * Decides over what a round found and ends it when nothing is left open: each reproduced finding is filed,
 * named a duplicate or held (`decideFilings`), and in `auto` the findings earlier rounds filed are verified or
 * reopened (`decideVerifications`). A `trial` round writes nothing to GitHub. It may run again: every move is
 * made from the state it was read in.
 */
export async function settleRound(
  deps: SettleDeps,
  roundId: number,
  seen: { explored: boolean; verify?: Replay },
): Promise<Settled> {
  const { db } = deps
  const read = await roundProgress(db, roundId)
  const { round } = read
  // Terminal deliveries only need earlier issues matching pending writes.
  const pendingOnly =
    round.state === 'running'
      ? undefined
      : read.findings.filter((f) => pendingFiling(round, f, deps)).map((f) => f.signature)
  const before = round.mode === 'auto' ? await filedBefore(deps, round, pendingOnly) : []
  const checks = await checkFixes(
    deps,
    round,
    before,
    reproducedSignatures(read.findings),
    round.state === 'running' ? seen.verify : undefined,
  )
  const now = (deps.now ?? (() => new Date()))()
  // A replay can add a recurrence while the round is running.
  const progress = checks.contained.size ? await roundProgress(db, roundId) : read
  const { findings } = progress
  const reproduced = findings.filter((f) => pendingFiling(progress.round, f, deps))
  const owners: FilingOwners =
    round.mode === 'auto' ? await recoverFilings(deps, round, reproduced, now) : new Map()
  const known = new Map(before.filter((b) => b.issueNumber !== null).map((b) => [b.signature, b]))
  const { filed, issues, used } =
    round.mode === 'auto'
      ? await filingHistory(db, round, owners)
      : { filed: new Set<string>(), issues: new Map<string, number>(), used: 0 }
  const filings = decideFilings(
    round.mode,
    reproduced.map((f) => ({
      id: f.id,
      severity: f.severity,
      signature: f.signature,
      openIssue: issues.get(f.signature) ?? known.get(f.signature)?.issueNumber ?? undefined,
    })),
    used,
  )
  const verdicts = decideVerifications(before, {
    reproduced: reproducedSignatures(findings),
    contained: checks.contained,
    passed: new Set(checks.passed.keys()),
  })
  for (const filing of filings) {
    const first = reproduced.find((f) => f.id === filing.id)!
    const others = reproduced.filter((f) => f.signature === first.signature && f.id !== first.id)
    const previous = known.get(first.signature)
    try {
      await applyFiling(
        deps,
        round,
        [first, ...others],
        filing,
        now,
        previous,
        verdicts.some((v) => v.id === previous?.id && v.event === 'still_there'),
        filed.has(first.signature),
      )
    } catch (error) {
      if (error instanceof GuardBlocked) await holdRefused(deps, round.id, first.signature, error)
      else if (!(error instanceof ReplayExpired)) throw error
    }
  }
  for (const verdict of verdicts) {
    if (verdict.event !== 'gone') continue
    const finding = before.find((b) => b.id === verdict.id)!
    await db.transaction(async (tx) => {
      const { round: locked, rows } = await signatureFindings(tx, round.id, finding.signature)
      if (rows.length || !allowsReplay(locked, deps)) return
      const original = await originalFinding(tx, finding.id)
      if (!original || original.issueNumber === null || !nextFindingState(original.state, 'gone'))
        return
      // The transaction can roll back after GitHub accepts the comment.
      const marker = `<!-- release-check:verified:${round.id}:${original.id} -->`
      const posted = await deps.findComment(
        round.repository,
        original.issueNumber,
        marker,
        new Date(round.startedAt.getTime() - 60_000),
      )
      if (
        !(await deps.issueClosed(round.repository, original.issueNumber)) ||
        !allowsReplay(locked, deps)
      )
        return
      const moved = await moveFinding(tx, original, 'gone', {
        checkedRoundId: round.id,
        evidence: sql`${releaseCheckFinding.evidence} || ${JSON.stringify(checks.passed.get(finding.id))}::jsonb`,
      })
      if (moved && !posted)
        await deps.comment(round.repository, original.issueNumber, [GONE(round), marker].join('\n'))
    })
  }
  const finishedAt = deps.now?.() ?? new Date()
  if (round.state === 'running' && roundExpired(round.startedAt, finishedAt))
    await endExpiredRounds(db, round.repository, finishedAt)
  const after = await roundProgress(db, roundId)
  const totals = filingTotals(after.findings)
  // Keep the terminal state and retry only outstanding issue claims.
  if (
    after.round.state !== 'running' &&
    (!allowsReplay(after.round, deps) ||
      !after.findings.some((f) => f.state === 'duplicate' && fromReplay(f)))
  )
    return {
      state: after.findings.some((f) => pendingFiling(after.round, f, deps))
        ? 'running'
        : after.round.state,
      ...totals,
    }
  let state = roundState({
    journeys: after.journeys.map((j) => j.state),
    findings: after.findings.map((f) => f.state),
    explored: seen.explored,
  })
  if (state !== 'running') {
    const [ended] = await db
      .update(releaseCheckRound)
      .set({
        state,
        endedAt: now,
        reason: state === 'incomplete' ? redactSecrets(incompleteReason(after.journeys)) : null,
      })
      .where(
        and(
          eq(releaseCheckRound.id, roundId),
          // A late recurrence can supersede ordinary settlement, never a timeout or block.
          sql`${releaseCheckRound.reason} is distinct from ${TIMEOUT_REASON}`,
          state === 'found'
            ? inArray(releaseCheckRound.state, ['running', 'passed', 'incomplete'])
            : eq(releaseCheckRound.state, 'running'),
        ),
      )
      .returning({ id: releaseCheckRound.id })
    if (!ended) {
      // Report the state that won the race, even if expiry happened after roundProgress.
      const [current] = await db
        .select({ state: releaseCheckRound.state })
        .from(releaseCheckRound)
        .where(eq(releaseCheckRound.id, roundId))
      state = current.state
    }
  }
  return { state, ...totals }
}
