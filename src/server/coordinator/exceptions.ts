import type { EXCEPTION_KINDS, TaskStage } from '../db/schema'
import { INTEGRATION_BRANCH } from '../../shared/branches'
import type { Read } from '../factory/doctor'
import type { HandoffCause } from '../factory/run-types'
import type { BaseHold } from '../factory/await-ci'
import { NO_CHANGE, NO_PULL_REQUEST, NO_TIME_LEFT } from '../factory/failure-reasons'
import { automaticRunsLeft } from '../factory/transitions'
import type { SecurityJudgement } from './security-judge'
import { AGENT_OUT_OF_TIME, retryableFailure } from '../../shared/panel'

/**
 * What the coordinator recognises as an exception of a task. Everything here decides over facts that
 * `exception-facts.ts` read, and reads nothing. A fact that could not be read is an exception of kind
 * `unknown`, never the absence of one.
 */

export type ExceptionKind = (typeof EXCEPTION_KINDS)[number]

/** The event that put the task where it is: its stage, what the factory recorded with it and its id. */
export type LastEvent = { stage: TaskStage; detail: Record<string, unknown> | null; id?: number }

/** A check the factory ran on a commit of the task, as `evidence` keeps it. */
export type CheckRun = {
  name: string
  command: string
  sha: string
  passed: boolean
  output: string
}

/** The repository of a task and its integration branch. */
export type TaskRepository = {
  fullName: string
  integrationBranch: string
  /** The repository keeps its own merge (`delivery: 'pull_request'`, #1550): no check of it is ever rerun. */
  pullRequestDelivery?: true
}

/** An open finding of the supervisor about a run of the task. */
export type OpenFinding = { id: number; kind: 'stalled' | 'orphaned'; detail: string }

/** What GitHub says of the pull request of a task: whether it conflicts with its base, and which base. */
export type PullRequestFacts = { conflicting: boolean; base: string; head?: string }

/** A check that failed on GitHub for the head of a pull request, with the lines its log or annotations gave. */
export type CiFailure = { name: string; url: string; lines: string[] }

/** What is known of one task when the coordinator looks at it. */
export type TaskFacts = {
  taskId: number
  stage: TaskStage
  headSha: string | null
  /** Its latest event, or null when it has none. */
  last: Read<LastEvent | null>
  /** The automatic runs since a person last started it. */
  automaticRuns: Read<number>
  findings: OpenFinding[]
  /**
   * Its pull request, read for a handoff on failed checks or an evaluation hold: absent for any
   * other task, null for one with no pull request.
   */
  pullRequest?: Read<PullRequestFacts | null>
  /**
   * The hold a red integration branch puts on the task, read only for a task waiting for the integration
   * branch's checks: absent for any other task, null when nothing holds it.
   */
  baseHold?: Read<BaseHold | null>
  /** When the facts were read, which is what the age of a hold is measured against. */
  at?: Date
  /**
   * The checks the factory ran on the task, oldest first, read only where `readsChecks` says the exception
   * needs them: absent for any other task.
   */
  checks?: Read<CheckRun[]>
  /** Where the task's work integrates, which a fix of a red base is filed on. */
  repository?: TaskRepository
  /**
   * The checks that failed on GitHub for the head of the pull request, read only where `readsCiOutput` says
   * nothing else quoted them and the pull request merges cleanly: absent for any other task.
   */
  ciFailures?: Read<CiFailure[]>
  /** The question of the builder that waits for an answer, read only for a task in `waiting`. */
  question?: { id: number; body: string; askedAt: Date }
}

/** An integration branch red this long while it holds a task is for a person. */
export const BASE_RED_LIMIT_MS = 30 * 60 * 1000

/** One exception: its kind, the task, the head it was seen on and what it was recognised by. */
export type TaskException = {
  kind: ExceptionKind
  taskId: number
  /** The task's head commit, or `none` for a task that never pushed. */
  head: string
  evidence: string
  /** The supervisor finding it came from. */
  findingId?: number
  /** The base its pull request conflicts with: the run must merge it before anything else. */
  conflictsWith?: string
  /** A conflict on work that must return to the owner after the base merge. */
  heldForEvaluation?: true
  /** This handoff must stay with the owner, even when an unblocker is available. */
  ownerOnly?: true
  /** For a release of the repository: every issue it would release, with its labels, which set the bump. */
  released?: ReleasedIssue[]
  /** A release of a red release branch is allowed by the checks of this `develop` head: `release()` refuses another. */
  verifiedHead?: string
  /** The repository's release mode is `trial`: the decision is recorded and nothing is applied. */
  trialOnly?: true
  /** What the checks that fail on the task's head printed, for a send-back (`failingOutput`). */
  checkOutput?: string
  /** What the failed GitHub Actions jobs of the pull request's head logged, for a send-back (`ciFailingOutput`). */
  ciOutput?: string
  /**
   * The checks that failed on GitHub for the pull request's head passed on the factory's own run of the same commit:
   * the failure is not the code's, so rerunning the failed jobs is the first thing to try.
   */
  rerunnable?: true
  /**
   * The task's repository keeps its own merge (`delivery: 'pull_request'`, #1573): every check must pass on its first
   * run there, so a rerun is never requested and a failed check goes back to the builder as a new commit.
   */
  pullRequestDelivery?: true
  /** The integration branch a merge with no agent brings into the branch of the task (`base_fixed`). */
  mergeFrom?: string
  /** The files a merge of the integration branch with no agent conflicted in (`base_conflict`). */
  conflictFiles?: string[]
  /** The integration branch that is red, for the issue that fixes it. */
  base?: RedBase
  /** The defect class the last three review rounds all found instances of (`review_same_defect`). */
  defect?: string
  /** What the security agent judged of a `security` exception, from a closed set (`security-judge.ts`). */
  security?: SecurityJudgement
}

/** An integration branch whose checks fail: where, on which commit, and how to run them when that is known. */
export type RedBase = {
  repository: string
  branch: string
  sha: string
  checks: string[]
  commands: { name: string; command: string }[]
}

/** An issue whose integrated work a release of its repository carries. */
export type ReleasedIssue = { issue: number; labels: string[] }

/**
 * Causes that directly name an exception. An evaluation hold stays a plain handoff unless
 * its pull request conflicts with the integration branch.
 */
const CAUSES = [
  'review_plateau',
  'review_unusable',
  'checks_unchanged',
  'checks_broke_after_review',
  'pull_conflict',
  'base_fixed',
  'ci_red',
  'security',
] as const satisfies readonly HandoffCause[]

/** How a handoff recorded before it carried a `cause` says why, at the start of its reason (`Run`). */
const REASON_PREFIXES: [string, (typeof CAUSES)[number]][] = [
  ["the repository's required checks failed and the agent changed nothing", 'checks_unchanged'],
  ['the review gave no usable verdict', 'review_unusable'],
  ['the reviewer still asked for changes after', 'review_plateau'],
]

const FAILED_CHECKS = 'What the failed checks reported:\n\n'

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Why a run handed its task over, from the handoff event; `handoff` when nothing says. */
export function causeOf(detail: Record<string, unknown> | null): ExceptionKind {
  const cause = CAUSES.find((known) => known === detail?.cause)
  if (cause) return cause
  const reason = text(detail?.reason)
  return REASON_PREFIXES.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? 'handoff'
}

/** What a `checks_unchanged` reason quotes of the checks that failed, or nothing. */
export function failedChecksOutput(reason: string): string {
  const at = reason.indexOf(FAILED_CHECKS)
  return at < 0 ? '' : reason.slice(at + FAILED_CHECKS.length).trim()
}

/**
 * What a `ci_red` reason quotes of the failed checks: everything after the line that names them, as
 * `integrate-after-ci` writes it (`evidenceOfNote`), or nothing.
 */
export function quotedCiOutput(reason: string): string {
  const at = reason.indexOf('\n\n')
  return at < 0 ? '' : reason.slice(at + 2).trim()
}

/** How much of the checks' output a send-back quotes, shared between the checks that fail. */
export const CHECK_OUTPUT_MAX = 3_000

const fenced = (output: string, max: number) =>
  output.trim().replace(/~{3,}/g, '~~').slice(-max) || '(no output)'

/** What each check whose last run on `head` failed printed, with its command, the end of each kept. */
export function failingOutput(runs: CheckRun[], head: string): string {
  const last = new Map<string, CheckRun>()
  for (const run of runs) if (run.sha === head) last.set(run.name, run)
  const failing = [...last.values()].filter((run) => !run.passed)
  const share = Math.floor(CHECK_OUTPUT_MAX / Math.max(failing.length, 1))
  return failing
    .map((r) => `${r.name} (\`${r.command}\`):\n~~~~text\n${fenced(r.output, share)}\n~~~~`)
    .join('\n\n')
}

/**
 * What the checks printed on the last commit one of them failed on: for a branch restored to a reviewed commit, the
 * rework that broke them. Empty when no check failed.
 */
export function brokenOutput(runs: CheckRun[]): string {
  const broken = runs.filter((run) => !run.passed).at(-1)
  return broken ? failingOutput(runs, broken.sha) : ''
}

/** Whether a rework that broke the checks reads them from GitHub Actions: only when the factory kept no output. */
export const readsBrokenCiOutput = (facts: Pick<TaskFacts, 'checks'>): boolean =>
  brokenOutput(facts.checks?.read ? facts.checks.value : []) === ''

const fencedStart = (lines: string[], max: number) =>
  lines.join('\n').replace(/~{3,}/g, '~~').slice(0, max)

/**
 * What each failed check of the pull request's head said on GitHub, with its link, the first lines of each kept.
 * A check whose log or annotations said nothing is left out: its name alone gives the agent nothing to fix.
 */
export function ciFailingOutput(failures: CiFailure[]): string {
  const telling = failures.filter((f) => f.lines.length > 0)
  const share = Math.floor(CHECK_OUTPUT_MAX / Math.max(telling.length, 1))
  return telling
    .map((f) => `${f.name} (${f.url}):\n~~~~text\n${fencedStart(f.lines, share)}\n~~~~`)
    .join('\n\n')
}

/**
 * Whether failed checks handed over are read from GitHub Actions: only when neither the handoff nor the
 * factory's own checks on the head kept any output to send back.
 */
export function readsCiOutput(
  reason: string,
  facts: Pick<TaskFacts, 'checks' | 'headSha'>,
): boolean {
  if (failedChecksOutput(reason) !== '') return false
  const runs = facts.checks?.read ? facts.checks.value : []
  return failingOutput(runs, facts.headSha ?? '') === ''
}

/** Checks still red after the run's attempts, as the run says it: one of them `failed at` a commit. */
const CHECKS_RED = new RegExp(`^${NO_PULL_REQUEST}.*"[^"]*" failed at [0-9a-f]{7}`, 's')

const CHECKS_RED_ON_MERGE =
  /^"[^"]+"(?:, "[^"]+")* failed on the work merged with \S+ at [0-9a-f]{7} \([0-9a-f]{7}\)$/

/** The failures the coordinator has an action for, by how the run starts their reason. */
const FAILURE_CAUSES: [ExceptionKind, (error: string) => boolean][] = [
  ['checks_red', (error) => CHECKS_RED.test(error)],
  ['checks_red_on_merge', (error) => CHECKS_RED_ON_MERGE.test(error)],
  ['out_of_time', (error) => error.startsWith(NO_TIME_LEFT) || AGENT_OUT_OF_TIME.test(error)],
  ['no_change', (error) => error.startsWith(NO_CHANGE)],
]

/** What kind of failure a run's error is: one the coordinator acts on, or a plain `failure`. */
export function failureCause(error: string): ExceptionKind {
  return FAILURE_CAUSES.find(([, matches]) => matches(error))?.[0] ?? 'failure'
}

const quotesFailedChecks = (kind: ExceptionKind) =>
  kind === 'checks_red' || kind === 'checks_red_on_merge'

/** The handoffs whose exception quotes the checks the factory ran. */
const CHECKED_CAUSES: ExceptionKind[] = ['checks_unchanged', 'checks_broke_after_review']

/** Whether recognising the exception of a task in `stage` needs the checks the factory ran on it. */
export function readsChecks(stage: TaskStage, detail: Record<string, unknown> | null): boolean {
  if (stage === 'handoff') return CHECKED_CAUSES.includes(causeOf(detail))
  if (stage !== 'failed') return false
  return (
    quotesFailedChecks(failureCause(text(detail?.error))) || retryableFailure(detail) === 'base'
  )
}

const unknown = (evidence: string) => ({ kind: 'unknown' as const, evidence })

type Found = Pick<
  TaskException,
  | 'kind'
  | 'evidence'
  | 'conflictsWith'
  | 'heldForEvaluation'
  | 'ownerOnly'
  | 'mergeFrom'
  | 'checkOutput'
  | 'ciOutput'
  | 'rerunnable'
  | 'conflictFiles'
  | 'base'
> & {
  identity?: string
}

/** The event that put the task in its stage, or the unknown exception that stands for it. */
function lastOf(facts: TaskFacts): LastEvent | Found {
  if (!facts.last.read) return unknown(`could not read ${facts.last.tried}: ${facts.last.error}`)
  const last = facts.last.value
  if (!last) return unknown(`the task is in ${facts.stage}, and it has no event`)
  if (last.stage !== facts.stage) {
    return unknown(`the task is in ${facts.stage}, and its last event is ${last.stage}`)
  }
  return last
}

/**
 * Whether the checks that failed on GitHub for the head of the pull request all passed on the factory's own run of
 * that same commit: the head GitHub failed is the task's head, the factory ran checks on it, and its last result of
 * each was a pass. Anything not read, or not on the same commit, is not evidence.
 */
export function passedHere(facts: TaskFacts): boolean {
  const { checks, ciFailures, pullRequest, headSha } = facts
  if (!headSha || !checks?.read || !ciFailures?.read || ciFailures.value.length === 0) return false
  const pull = pullRequest?.read ? pullRequest.value : null
  if (pull?.head !== headSha) return false
  const last = new Map<string, boolean>()
  for (const run of checks.value) if (run.sha === headSha) last.set(run.name, run.passed)
  return last.size > 0 && [...last.values()].every(Boolean)
}

/** Failed checks the agent did not answer, with the base to merge when their pull request conflicts with it. */
function checksUnchanged(reason: string, facts: TaskFacts): Found {
  const { pullRequest, checks, ciFailures } = facts
  if (pullRequest && !pullRequest.read) {
    return unknown(`could not read ${pullRequest.tried}: ${pullRequest.error}`)
  }
  const found: Found = { kind: 'checks_unchanged', evidence: failedChecksOutput(reason) }
  const pull = pullRequest?.value
  if (pull?.conflicting) return { ...found, conflictsWith: pull.base }
  if (ciFailures && !ciFailures.read) {
    return unknown(`could not read ${ciFailures.tried}: ${ciFailures.error}`)
  }
  // The handoff may have kept no output: what the factory's own checks printed on the head stands in for it,
  // and what GitHub Actions logged for the pull request's head when the factory kept nothing either.
  const quoted = checks?.read
    ? { checkOutput: failingOutput(checks.value, facts.headSha ?? '') }
    : {}
  const logged = ciFailures ? { ciOutput: ciFailingOutput(ciFailures.value) } : {}
  return {
    ...found,
    ...quoted,
    ...logged,
    ...(passedHere(facts) ? { rerunnable: true as const } : {}),
  }
}

/** Required checks that still fail after the automatic runs, with what the handoff or GitHub Actions said of them. */
function ciRed(reason: string, facts: TaskFacts): Found {
  const { ciFailures } = facts
  if (ciFailures && !ciFailures.read) {
    return unknown(`could not read ${ciFailures.tried}: ${ciFailures.error}`)
  }
  const found: Found = { kind: 'ci_red', evidence: quotedCiOutput(reason) }
  return ciFailures ? { ...found, ciOutput: ciFailingOutput(ciFailures.value) } : found
}

/**
 * A rework after the review that broke the checks, its branch restored to the reviewed commit, with what the checks
 * printed on the commit that broke them, or what GitHub Actions logged when the factory kept nothing.
 */
function checksBroke(evidence: string, facts: TaskFacts): Found {
  for (const read of [facts.checks, facts.ciFailures]) {
    if (read && !read.read) return unknown(`could not read ${read.tried}: ${read.error}`)
  }
  const { checks, ciFailures } = facts
  return {
    kind: 'checks_broke_after_review',
    evidence,
    checkOutput: brokenOutput(checks?.read ? checks.value : []),
    ...(ciFailures?.read ? { ciOutput: ciFailingOutput(ciFailures.value) } : {}),
  }
}

/** The integration branch of the task, when its repository is known. */
const integrationOf = (facts: TaskFacts) => facts.repository?.integrationBranch

/** The security review's blocking findings after the reason it blocked, for the judge and for a person. */
function withFindings(reason: string, detail: Record<string, unknown> | null): string {
  const findings = Array.isArray(detail?.findings) ? (detail.findings as unknown[]) : []
  const lines = findings.flatMap((f) => {
    const found = f as { severity?: unknown; file?: unknown; issue?: unknown }
    return typeof found.issue === 'string' && found.severity !== 'minor'
      ? [`- ${typeof found.file === 'string' ? found.file : '(no file)'}: ${found.issue}`]
      : []
  })
  return lines.length > 0 ? `${reason}\n${lines.join('\n')}` : reason
}

function byCause(last: LastEvent, facts: TaskFacts): Found {
  const kind = causeOf(last.detail)
  const reason = text(last.detail?.reason)
  const evidence = reason || 'the handoff recorded no reason'
  const base = integrationOf(facts)
  const pull = facts.pullRequest
  if (last.detail?.cause === 'owner_approval') return { kind: 'handoff', evidence, ownerOnly: true }
  // A retargeted pull request says nothing about conflicts with the integration branch.
  const held = last.detail?.cause === 'agent_configuration'
  if (pull?.read && pull.value && pull.value.base !== (base ?? INTEGRATION_BRANCH)) {
    return {
      kind: held ? 'handoff' : kind,
      ownerOnly: true,
      evidence: `the pull request targets ${pull.value.base} instead of ${base ?? INTEGRATION_BRANCH} (${evidence})`,
    }
  }
  if (held) {
    if (pull && !pull.read) return unknown(`could not read ${pull.tried}: ${pull.error}`)
    if (pull?.value?.conflicting) {
      return {
        kind: 'pull_conflict',
        evidence,
        conflictsWith: pull.value.base,
        heldForEvaluation: true,
      }
    }
    return { kind: 'handoff', evidence, ownerOnly: true }
  }
  if (kind === 'checks_unchanged') return checksUnchanged(reason, facts)
  if (kind === 'ci_red') return ciRed(reason, facts)
  if (kind === 'checks_broke_after_review') return checksBroke(evidence, facts)
  if (kind === 'security') return { kind, evidence: withFindings(evidence, last.detail) }
  if (kind === 'pull_conflict' && base) return { kind, evidence, conflictsWith: base }
  if (kind === 'base_fixed' && base) return { kind, evidence, mergeFrom: base }
  return { kind, evidence }
}

/**
 * A handoff by its cause. Like a failure, it is told apart by its event: a run sent back that hands over again on
 * the same head is a second handoff, which gets a decision of its own.
 */
function handedOver(last: LastEvent, facts: TaskFacts): Found {
  const found = byCause(last, facts)
  if (found.kind === 'unknown' || facts.headSha === null || last.id === undefined) return found
  // A corrected base can make the same checks handoff actionable without a new event.
  const suffix = found.ownerOnly && found.kind !== 'handoff' ? ':retargeted' : ''
  return { ...found, identity: `${facts.headSha}@${last.id}${suffix}` }
}

/**
 * A failure of the work by its cause, or a merge of the integration branch with no agent that conflicted. Those the
 * coordinator acts on are told apart by their event, since an
 * agent that is sent back and fails the same way on the same head is a second failure, not the first one again.
 */
function failedWork(error: string, last: LastEvent, facts: TaskFacts): Found {
  const conflict = baseConflictOf(last.detail)
  const kind = conflict ? 'base_conflict' : failureCause(error)
  if (kind === 'failure') return { kind, evidence: error }
  const identity =
    facts.headSha !== null && last.id !== undefined ? `${facts.headSha}@${last.id}` : undefined
  const found: Found = { kind, evidence: error, ...(identity ? { identity } : {}), ...conflict }
  if (!quotesFailedChecks(kind)) return found
  const checks = facts.checks
  if (checks && !checks.read) return unknown(`could not read ${checks.tried}: ${checks.error}`)
  return { ...found, checkOutput: failingOutput(checks?.value ?? [], facts.headSha ?? '') }
}

/** The red base of a task, when its repository is known, with the commands of its checks the task ran. */
function redBase(facts: TaskFacts, red: { sha: string; checks: string[] }): Pick<Found, 'base'> {
  if (!facts.repository) return {}
  const runs = facts.checks?.read ? facts.checks.value : []
  const command = new Map(runs.map((r) => [r.name, r.command]))
  const commands = red.checks.flatMap((name) => {
    const known = command.get(name)
    return known === undefined ? [] : [{ name, command: known }]
  })
  const { fullName, integrationBranch } = facts.repository
  const base: RedBase = { repository: fullName, branch: integrationBranch, ...red, commands }
  return { base }
}

/**
 * A merge of the integration branch with no agent that conflicted (`Run.mergeBase`), with the branch and the
 * files the run recorded; nothing when the failure names no branch.
 */
function baseConflictOf(detail: Record<string, unknown> | null) {
  const conflict = detail?.baseConflict as { branch?: unknown; files?: unknown } | undefined
  if (typeof conflict?.branch !== 'string') return undefined
  const files = Array.isArray(conflict.files)
    ? conflict.files.filter((f): f is string => typeof f === 'string')
    : []
  return { conflictsWith: conflict.branch, conflictFiles: files }
}

const baseRedOf = (detail: Record<string, unknown> | null) =>
  detail?.baseRed as { sha: string; checks: string[] }

/**
 * A failure that passes by itself (a quota, a blocker, an environment or a red base with retries left) is none.
 * Checks that still fail on the integration branch once the retries are over are a `base_red`, for a person.
 */
function failed(last: LastEvent, facts: TaskFacts): Found | undefined {
  const { automaticRuns } = facts
  const error = text(last.detail?.error) || 'the failure recorded no error'
  const retryable = retryableFailure(last.detail)
  if (retryable === null) return failedWork(error, last, facts)
  if (retryable !== 'environment' && retryable !== 'base') return undefined
  if (!automaticRuns.read) {
    return unknown(`could not read ${automaticRuns.tried}: ${automaticRuns.error}`)
  }
  if (automaticRunsLeft(automaticRuns.value)) return undefined
  if (retryable === 'environment') return { kind: 'environment', evidence: error }
  return { kind: 'base_red', evidence: error, ...redBase(facts, baseRedOf(last.detail)) }
}

const isFound = (value: LastEvent | Found): value is Found => 'kind' in value

/** What the stage of the task says is wrong with it. */
function ofStage(facts: TaskFacts): Found | undefined {
  if (facts.stage !== 'handoff' && facts.stage !== 'failed') return undefined
  const last = lastOf(facts)
  if (isFound(last)) return last
  return facts.stage === 'handoff' ? handedOver(last, facts) : failed(last, facts)
}

const short = (sha: string) => sha.slice(0, 7)

/** What a red integration branch does to the task: nothing before the limit, an exception after it. */
function ofBase(facts: TaskFacts): Found | undefined {
  const read = facts.baseHold
  if (!read) return undefined
  if (!read.read) return unknown(`could not read ${read.tried}: ${read.error}`)
  const hold = read.value
  if (!hold) return undefined
  const since = Date.parse(hold.since)
  const red = (facts.at ?? new Date()).getTime() - since
  if (red < BASE_RED_LIMIT_MS) return undefined
  const minutes = Math.floor(red / 60_000)
  const forHow = minutes < 120 ? `${minutes} minutes` : `${Math.floor(minutes / 60)} hours`
  return {
    kind: 'base_red',
    evidence: `the integration branch has been red for ${forHow} on ${hold.checks.join(', ')}, and the task waits for ${hold.checks.length === 1 ? 'it' : 'them'} to pass there`,
    // The start is part of it: a hold that cleared and came back on the same commit is another hold.
    identity: `${short(hold.sha)}:${hold.checks.join(',')}@${hold.since}`,
    ...redBase({ ...facts, checks: undefined }, { sha: hold.sha, checks: hold.checks }),
  }
}

/** How long a question of the builder waits before the coordinator looks into it. */
export const QUESTION_WAIT_MS = 60 * 60 * 1000

export const automaticAnswerAt = (askedAt: Date) => new Date(askedAt.getTime() + QUESTION_WAIT_MS)

/** A question the builder asked that nobody answered for a while: its identity is the question, not the commit. */
function ofQuestion(facts: TaskFacts): Found | undefined {
  const { question } = facts
  if (facts.stage !== 'waiting' || !question) return undefined
  if ((facts.at ?? new Date()) < automaticAnswerAt(question.askedAt)) return undefined
  return {
    kind: 'builder_question',
    evidence: question.body,
    identity: `question:${question.id}`,
  }
}

/** Every exception of a task: one for each open finding, and one for its stage or its hold when it has one. */
export function recognise(facts: TaskFacts): TaskException[] {
  const at = {
    taskId: facts.taskId,
    head: facts.headSha ?? 'none',
    ...(facts.repository?.pullRequestDelivery ? { pullRequestDelivery: true as const } : {}),
  }
  const fromFindings = facts.findings.map((f) => ({
    kind: f.kind,
    ...at,
    evidence: f.detail,
    findingId: f.id,
  }))
  const found = ofStage(facts) ?? ofBase(facts) ?? ofQuestion(facts)
  if (!found) return fromFindings
  const { identity, ...rest } = found
  return [...fromFindings, { ...rest, ...at, ...(identity ? { head: identity } : {}) }]
}
