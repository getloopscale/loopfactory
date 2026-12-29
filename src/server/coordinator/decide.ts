import type { COORDINATOR_ACTIONS, COORDINATOR_OUTCOMES } from '../db/schema'
import type { Bump } from '../factory/release'
import { conflictNote } from '../panel/actions'

import type { ExceptionKind, RedBase, TaskException } from './exceptions'
import type { CoordinatorMode } from './mode'
import { bumpFor } from './release-train'
import { securityDecision } from './security-judge'
import type { RedesignDraft } from './redesign'
import type { ScopeDraft } from './scope'

/**
 * One action, from a closed set, for an exception of a task. A pure function of the exception and what the
 * coordinator already recorded for the task: it reads nothing and changes nothing, and `apply.ts` carries
 * out what it says.
 */

export type CoordinatorActionKind = (typeof COORDINATOR_ACTIONS)[number]
export type CoordinatorOutcome = (typeof COORDINATOR_OUTCOMES)[number]

/** A decision the coordinator already recorded for the task. */
export type RecordedAction = {
  exceptionKind: ExceptionKind
  headSha: string
  action: CoordinatorActionKind
  outcome: CoordinatorOutcome
  /** When it was recorded: how long a fact has been unreadable is measured from its first `wait`. */
  at?: Date
  /** `unblocker` when the unblocker proposed it: its own cap counts these. */
  by?: 'unblocker'
}

export type Decision = {
  action: CoordinatorActionKind
  /** Why, as a person reads it. */
  reason: string
  /** The feedback a send-back gives the run. */
  note?: string
  /** The bump a release asks for (`release-train.ts`). */
  bump?: Bump
  /** The finding a retry resolves. */
  findingId?: number
  /** What the drafter wrote for a `scope`, filled by `draft.ts` after the decision. */
  draft?: ScopeDraft
  /** What the drafter wrote for a `redesign`, filled by `draft.ts` after the decision. */
  redesign?: RedesignDraft
  /** Verified input kept only until apply, separate from the model answer recorded in the action. */
  redesignIssue?: { title: string; body: string; hash: string; headSha: string; planId?: number }
  /** The drafter's answer when it did not parse, kept for a person to read. */
  answer?: string
  /** What drafting cost, in USD. */
  costUsd?: number
  /** Why drafting failed, when it threw: the action is then recorded as failed. */
  failure?: string
  /** The red integration branch whose fix a `fix_base` files. */
  base?: RedBase
  /** The reply an `answer` posts on the issue. */
  answerText?: string
  /** The open issue a `blocked_by` names. */
  blockedBy?: number
  /** The commit or run a `resolve_elsewhere` rests on, and the note that says where. */
  evidenceFor?: { commit?: string; run?: string }
  /** `unblocker` when the unblocker investigated an escalation and this is what it proposed. */
  by?: 'unblocker'
  /** A `wait` after the first one: nothing is recorded, since the first says since when. */
  quiet?: true
  /** A rework limit escalated it, so the unblocker is not asked for another action. */
  limit?: 'family'
}

/**
 * A task gets at most this many applied actions of one family; the next exception of that family stays with a
 * person. A rework of the checks and an unblocking of the review answer different things, so neither uses up the
 * other's budget.
 */
export const MAX_APPLIED = 2

/** Timeouts on new commits have their own allowance across the whole task. */
const MAX_CONTINUATIONS = 4

/**
 * What an action on the task answers: its checks (and its base), its review (and a run that stalled), or an advisory
 * the security review blocked on.
 */
type Family = 'checks' | 'review' | 'security'

const FAMILY: Partial<Record<ExceptionKind, Family>> = {
  checks_unchanged: 'checks',
  checks_red: 'checks',
  checks_red_on_merge: 'checks',
  out_of_time: 'checks',
  no_change: 'checks',
  base_conflict: 'checks',
  pull_conflict: 'checks',
  base_fixed: 'checks',
  ci_red: 'checks',
  checks_broke_after_review: 'checks',
  review_plateau: 'review',
  review_same_defect: 'review',
  review_unusable: 'review',
  stalled: 'review',
  orphaned: 'review',
  security: 'security',
}

/** A fact unreadable this long is for a person; until then each pass reads it again. */
export const UNKNOWN_LIMIT_MS = 60 * 60_000

/** A `wait` older than this belongs to an earlier time the fact could not be read, not to this one. */
const EPISODE_MS = 2 * UNKNOWN_LIMIT_MS

const commitOf = (head: string) => head.split('@')[0]
const short = (sha: string) => sha.slice(0, 7)

/**
 * A security exception waits for a fix upstream until the registry lists one, which ends the exception: its first
 * wait is its decision on the head, or every pass would ask the judge again and record another wait (#808).
 */
const waitsUpstream = (exception: TaskException, r: RecordedAction) =>
  exception.kind === 'security' && r.action === 'wait'

/**
 * Whether this exception already has a decision on this head: one exception, one decision per head. A trial
 * decision applied nothing, so in `auto` it leaves the head free; in `trial` it counts, or every pass would
 * record the same exception again. A deferred row is no decision, since an unreadable fact is read again, except
 * for the wait of a security exception.
 */
export const seen = (
  exception: TaskException,
  recorded: RecordedAction[],
  mode: CoordinatorMode,
): boolean =>
  recorded.some(
    (r) =>
      r.exceptionKind === exception.kind &&
      r.headSha === exception.head &&
      (r.outcome !== 'deferred' || waitsUpstream(exception, r)) &&
      (mode === 'trial' || r.outcome !== 'trial'),
  )

const escalate = (reason: string): Decision => ({ action: 'escalate', reason })

/** What the coordinator knows besides the exception: what it recorded for the task, and the time. */
type Context = { recorded: RecordedAction[]; now: Date }

const mergedBefore = (recorded: RecordedAction[]) =>
  recorded.some((r) => r.action === 'merge_base' && r.outcome === 'applied')

/**
 * A pull request that conflicts with its base gets the base merged by the factory, and every try after the first is
 * the same merge again, never a send-back to the builder: a conflict git cannot settle goes to the merge agent, the
 * factory commits its resolution and the resolution review reads it (#227, #1777). The family limit (`MAX_APPLIED`)
 * bounds the tries. An earlier merge counts as applied even when its run never ended, so only the wording differs.
 */
function mergeConflictingBase(
  base: string,
  what: string,
  why: string,
  { recorded }: Context,
): Decision {
  if (mergedBefore(recorded)) {
    return {
      action: 'merge_base',
      reason: `${what}, and its pull request still conflicts with ${base} after the factory merged it before: the factory merges ${base} into its branch again, the merge agent resolves what conflicts, and the checks and the review read the merge`,
      note: `The coordinator merges ${base} into this branch again: its pull request still conflicts with ${base}, and ${why}. The factory merges it, the merge agent resolves what conflicts and the factory commits the resolution; the checks and the review read the merge.`,
    }
  }
  return {
    action: 'merge_base',
    reason: `${what}, and its pull request conflicts with ${base}: the factory merges ${base} into its branch with no agent, and the checks and the review read the merge`,
    note: `The coordinator merges ${base} into this branch: its pull request conflicts with ${base}, and ${why}. No agent runs; the checks and the review read the merge.`,
  }
}

/** Whether the checks of this commit were already rerun by the coordinator: one rerun per commit, whatever the exception. */
export const rerunDone = (recorded: RecordedAction[], head: string): boolean => {
  const sha = commitOf(head)
  return recorded.some(
    (r) => r.action === 'rerun_checks' && r.outcome === 'applied' && commitOf(r.headSha) === sha,
  )
}

/**
 * What the failed checks printed, for a send-back: the handoff's output first, then what the factory's own checks
 * printed on the head, then what the failed GitHub Actions jobs logged when the factory kept nothing. Empty when
 * nothing said anything.
 */
export function failingOutputOf({
  evidence,
  checkOutput,
  ciOutput,
}: Pick<TaskException, 'evidence' | 'checkOutput' | 'ciOutput'>): {
  output: string
  source: string
} {
  const kept = evidence || checkOutput || ''
  const output = kept || ciOutput || ''
  const source = kept === '' ? 'the failed GitHub Actions jobs logged' : 'the checks reported'
  return { output, source }
}

function sendBack(exception: TaskException, context: Context): Decision {
  const { head, evidence, conflictsWith, checkOutput, ciOutput } = exception
  const what = `the required checks failed on ${short(head)} and the last run changed nothing`
  if (conflictsWith !== undefined) {
    const why = `the last run changed nothing after the required checks failed on ${short(head)}`
    return mergeConflictingBase(conflictsWith, what, why, context)
  }
  // Failed on GitHub and passed on the factory's own run of this commit: run the failed jobs again, once. Never in a
  // repository that keeps its own merge, where every check must pass on its first run (#1573).
  if (
    exception.rerunnable &&
    !exception.pullRequestDelivery &&
    !rerunDone(context.recorded, head)
  ) {
    return {
      action: 'rerun_checks',
      reason: `${what}, but the same commit passed the factory's own checks: the failed GitHub Actions jobs run again, once`,
    }
  }
  const { output, source } = failingOutputOf({ evidence, checkOutput, ciOutput })
  if (output === '') {
    return escalate(`${what}, but the handoff kept no output of the checks to send back`)
  }
  return {
    action: 'send_back',
    reason: `${what}: sent back on its branch with what ${source}`,
    note: `The coordinator sent this back: the repository's required checks failed on ${short(head)} and the last run changed nothing. Fix what they report.\n\n${output}`,
  }
}

/** Work held for evaluation always goes through the base merge, even on a second conflict. */
function pullConflict(exception: TaskException, context: Context): Decision {
  const { evidence, conflictsWith } = exception
  if (exception.heldForEvaluation && conflictsWith) {
    return {
      action: 'merge_base',
      reason: `The pull request held for evaluation conflicts with ${conflictsWith} (${evidence}).`,
      note: `Merge ${conflictsWith} into the work branch and keep the pull request on hold for evaluation.`,
    }
  }
  const what = `the pull request still conflicted after the automatic runs (${evidence})`
  if (conflictsWith === undefined) {
    return escalate(`${what}, but the integration branch of its repository is not known`)
  }
  return mergeConflictingBase(conflictsWith, what, 'the automatic runs did not resolve it', context)
}

/** The base passes the checks blamed on it again: a merge of it, with no agent, gives the checks a new commit. */
function baseFixed({ evidence, mergeFrom }: TaskException): Decision {
  const what = `the integration branch passes the checks again and the pull request still has to merge it (${evidence})`
  if (mergeFrom === undefined) {
    return escalate(`${what}, but the integration branch of its repository is not known`)
  }
  return {
    action: 'merge_base',
    reason: `${what}: the factory merges ${mergeFrom} into its branch with no agent, and the checks and the review read the merge`,
    note: `The coordinator merges ${mergeFrom} into this branch: the required checks failed on its pull request while they failed on ${mergeFrom} too, ${mergeFrom} passes them now, and a check runs again only on a new commit. No agent runs; the checks and the review read the merge.`,
  }
}

/** Required checks that still fail after the automatic runs go back to the agent, with what they reported. */
function ciRed({ head, evidence, ciOutput }: TaskException): Decision {
  const what = `the required checks of the pull request still failed on ${short(head)} after the automatic runs`
  const output = evidence || ciOutput || ''
  if (output === '') {
    return escalate(`${what}, but nothing said what they reported to send back`)
  }
  const source = evidence === '' ? 'the failed GitHub Actions jobs logged' : 'the checks reported'
  return {
    action: 'send_back',
    reason: `${what}: sent back on its branch with what ${source}`,
    note: `The coordinator sent this back: the repository's required checks still failed on ${short(head)} after the automatic runs. Start from the branch as it is and fix what they report.\n\n${output}`,
  }
}

/**
 * The rework after a review broke the checks, and the branch went back to the reviewed commit that passed them. The
 * review was not the problem, so nothing is scoped: the agent gets the branch back with what the checks printed on
 * the commit that broke them, to make the change the review asked for without breaking them.
 */
function checksBroke({ head, evidence, checkOutput, ciOutput }: TaskException): Decision {
  const what = `the rework after the review broke the checks, and the branch went back to ${short(head)} (${evidence})`
  const output = checkOutput || ciOutput || ''
  if (output === '') {
    return escalate(`${what}, but no output of the checks it broke was found to send back`)
  }
  const source = checkOutput ? 'the checks reported' : 'the failed GitHub Actions jobs logged'
  return {
    action: 'send_back',
    reason: `${what}: sent back on its branch with what ${source}`,
    note: `The coordinator sent this back: the last rework after the review broke the repository's required checks, so the branch was restored to ${short(head)}, which passed them and was reviewed. Start from the branch as it is, make the change the review asked for (its findings are on the draft pull request), and keep these checks passing. What they reported on the rework that broke them:\n\n${output}`,
  }
}

/** A merge of the integration branch with no agent that conflicted goes to the agent, with the files. */
function baseConflict({ evidence, conflictsWith, conflictFiles }: TaskException): Decision {
  const what = `the factory could not merge ${conflictsWith ?? 'the integration branch'}`
  if (conflictsWith === undefined) {
    return escalate(`${what} on its own (${evidence}), but the failure names no branch to merge`)
  }
  return {
    action: 'send_back',
    reason: `${what} into the branch on its own (${evidence}): sent back on its branch to resolve the conflict`,
    note: conflictNote(conflictsWith, conflictFiles ?? []),
  }
}

/** A failed run continues on its branch: one that never pushed has none, and is for a person. */
const onBranch =
  (decision: (exception: TaskException, context: Context) => Decision) =>
  (exception: TaskException, context: Context): Decision =>
    exception.head === 'none'
      ? escalate(
          `the run failed (${exception.evidence}), but it pushed no branch to send the work back on`,
        )
      : decision(exception, context)

function checksRed({ kind, head, evidence, checkOutput }: TaskException): Decision {
  const merged = kind === 'checks_red_on_merge'
  const failure = `required checks still failed on ${short(head)} after the run's attempts (${evidence})`
  const what = merged ? evidence : `the ${failure}`
  const feedback = merged ? evidence : `the repository's ${failure}`
  if (!checkOutput) {
    return escalate(
      `${what}, but no output of a failing check on that commit was found to send back`,
    )
  }
  return {
    action: 'send_back',
    reason: `${what}: sent back on its branch with what they printed`,
    note: `The coordinator sent this back: ${feedback}. Start from the branch as it is and fix what they report.\n\n${checkOutput}`,
  }
}

const outOfTime = ({ head, evidence }: TaskException): Decision => ({
  action: 'send_back',
  reason: `the run ran out of time on ${short(head)} (${evidence}): sent back on its branch to continue from where it stopped`,
  note: `The coordinator sent this back: the last run ran out of time before it finished (${evidence}). Continue from the branch as it is now, without starting over. Finish the smallest change that satisfies the issue, and before you stop run only the tests of the files you touched: the factory runs the repository's checks after you.`,
})

/** An agent that changed nothing is sent back once; the second time it is a person's to decide. */
function noChange({ head, evidence }: TaskException, { recorded }: Context): Decision {
  const what = `the agent made no change on ${short(head)}`
  const before = recorded.some(
    (r) => r.exceptionKind === 'no_change' && r.action === 'send_back' && r.outcome === 'applied',
  )
  if (before) {
    return escalate(
      `${what} again (${evidence}), after it was already sent back once for that: a person decides what comes next`,
    )
  }
  return {
    action: 'send_back',
    reason: `${what} (${evidence}): sent back once to make the change or show where the code already does it`,
    note: `The coordinator sent this back: the last run made no change to the repository, so nothing shows the issue is resolved. What the run recorded:\n\n${evidence}\n\nMake the change the issue asks for. If the code already does what it asks, say so with the evidence: the file and the line that do it, and the test that proves it.`,
  }
}

/** When the coordinator first waited on this fact in the current episode, or nothing. */
function waitingSince({ kind, head }: TaskException, { recorded, now }: Context) {
  const times = recorded
    .filter((r) => r.action === 'wait' && r.exceptionKind === kind && r.headSha === head && r.at)
    .map((r) => r.at!.getTime())
    .filter((at) => now.getTime() - at < EPISODE_MS)
  return times.length === 0 ? undefined : Math.min(...times)
}

/** A fact that could not be read is read again on the next passes, and is a person's after an hour. */
function unreadable(exception: TaskException, context: Context): Decision {
  const { evidence } = exception
  const since = waitingSince(exception, context)
  if (since === undefined) {
    return {
      action: 'wait',
      reason: `the coordinator could not tell what is wrong (${evidence}): it reads it again on the next passes, and escalates it if it still cannot within an hour`,
    }
  }
  const waited = context.now.getTime() - since
  const minutes = Math.floor(waited / 60_000)
  if (waited >= UNKNOWN_LIMIT_MS) {
    return escalate(
      `the coordinator could not tell what is wrong for ${minutes} minutes: ${evidence}`,
    )
  }
  return {
    action: 'wait',
    quiet: true,
    reason: `the coordinator still could not tell what is wrong after ${minutes} minutes (${evidence})`,
  }
}

/** A red integration branch gets its fix filed as an issue of its repository; the task waits as before. */
function fixBase({ evidence, base }: TaskException): Decision {
  if (!base) {
    return escalate(
      `${evidence}, but the repository it fails on is not known: a person looks at why the integration branch fails`,
    )
  }
  return {
    action: 'fix_base',
    base,
    reason: `${evidence}: its fix is filed on ${base.repository} as an issue for the factory, and the task keeps waiting for ${base.branch} to pass`,
  }
}

function retryFromFinding({ kind, evidence, findingId }: TaskException): Decision {
  const what = `the supervisor found the run ${kind} (${evidence})`
  if (findingId === undefined) return escalate(`${what}, but no finding was named to retry from`)
  return { action: 'retry_from_finding', findingId, reason: `${what}: retried from its finding` }
}

/** Releases the repository through `release()`, with the bump its issues allow. */
function releaseRepository({ kind, head, evidence, released }: TaskException): Decision {
  if (!released) return escalate(`${evidence}, but the issues it would release are not known`)
  const bump = bumpFor(released.map((issue) => issue.labels))
  const how =
    kind === 'release_retry'
      ? `the release on ${short(head)} was refused for a cause that ends by itself, so it is tried once more, as a ${bump}`
      : `released as a ${bump}`
  return { action: 'release', bump, reason: `${evidence}: ${how}` }
}

/**
 * A review whose last three rounds found instances of one defect class gets its design changed, once: the drafter
 * writes the change into the issue, and the task goes back on its branch. A second one is a person's.
 */
function redesign({ head, evidence, defect }: TaskException, { recorded }: Context): Decision {
  const what = `every one of the last three review rounds on ${short(head)} found another instance of one defect class (${defect ?? 'unnamed'})`
  const before = recorded.find((r) => r.action === 'redesign' && r.outcome === 'applied')
  if (before) {
    return {
      ...escalate(
        `${what}, after the coordinator already changed the design on ${short(before.headSha)}: a person decides what comes next`,
      ),
      limit: 'family',
    }
  }
  return {
    action: 'redesign',
    reason: `${what} (${evidence}): the design is changed to remove it, written into the issue, and the task sent back on its branch`,
  }
}

const BY_KIND: Partial<
  Record<ExceptionKind, (exception: TaskException, context: Context) => Decision>
> = {
  checks_unchanged: sendBack,
  base_conflict: onBranch(baseConflict),
  checks_red: onBranch(checksRed),
  checks_red_on_merge: onBranch(checksRed),
  out_of_time: onBranch(outOfTime),
  no_change: onBranch(noChange),
  pull_conflict: pullConflict,
  base_fixed: baseFixed,
  ci_red: onBranch(ciRed),
  checks_broke_after_review: onBranch(checksBroke),
  review_plateau: ({ head, evidence }) => ({
    action: 'scope',
    reason: `the reviewer still asked for changes on ${short(head)} (${evidence}): the requests are scoped, the rest filed as a follow-up, and the task sent back on its branch`,
  }),
  review_same_defect: redesign,
  review_unusable: ({ head, evidence }) => ({
    action: 'review_again',
    reason: `the review gave no usable verdict on ${short(head)} (${evidence}): the same branch runs again to be reviewed`,
  }),
  stalled: retryFromFinding,
  orphaned: retryFromFinding,
  environment: ({ evidence }) =>
    escalate(
      `the environment failed past its automatic retries (${evidence}): credentials, spend limits and the GitHub App are for a person`,
    ),
  unknown: unreadable,
  release_ready: releaseRepository,
  release_retry: releaseRepository,
  queue_blocked: ({ evidence }) => ({
    action: 'prioritise',
    reason: `${evidence}: its job goes ahead of the repository's other queued tasks`,
  }),
  release_blocked: ({ head, evidence }) =>
    escalate(
      `the release branch is red (${evidence}): the release train waits on ${short(head)} until it is green again, and a person looks at it`,
    ),
  base_red: fixBase,
  builder_question: ({ evidence }) =>
    escalate(`the builder's question has waited for an answer: ${evidence}`),
  security: (exception) => securityDecision(exception),
  publication_stalled: ({ evidence }) =>
    escalate(
      `${evidence}. The release train holds the repository until it ends, so a person looks at the release workflow and its Version Packages pull request`,
    ),
}

/** History is in decision order. A new failure event on the same commit is not progress. */
function reworkLimit(exception: TaskException, recorded: RecordedAction[]): Decision | undefined {
  const family = FAMILY[exception.kind]
  if (!family) return

  const commits = new Set<string>()
  const applied: RecordedAction[] = []
  let continuations = 0
  for (const row of recorded) {
    if (row.outcome !== 'applied') continue
    const sha = commitOf(row.headSha)
    const continued = row.exceptionKind === 'out_of_time' && row.action === 'send_back'
    if (continued) continuations++
    // Older runs could continue on an unchanged commit. Those still spent a checks rework.
    if (FAMILY[row.exceptionKind] === family && (!continued || commits.has(sha))) {
      applied.push(row)
    }
    commits.add(sha)
  }

  if (exception.kind === 'out_of_time') {
    if (commits.has(commitOf(exception.head))) {
      return {
        ...escalate(
          `the run ran out of time on ${short(exception.head)}, a commit the coordinator already acted on`,
        ),
        limit: 'family',
      }
    }
    if (continuations >= MAX_CONTINUATIONS) {
      return {
        ...escalate(
          `the coordinator already sent this task back ${continuations} times to continue after running out of time`,
        ),
        limit: 'family',
      }
    }
    return
  }
  if (applied.length >= MAX_APPLIED) {
    const tried = applied.map((r) => `${r.action} for ${r.exceptionKind} on ${short(r.headSha)}`)
    return {
      ...escalate(
        `the coordinator already applied ${tried.join(', ')} on this task: a person decides what comes next`,
      ),
      limit: 'family',
    }
  }
}

/**
 * The one action for this exception, given what was already recorded for its task and the time. Only the kinds of a
 * family are limited: a release, a reordering or a fix of the base is the repository's, not a rework of the task it
 * is recorded on, and the others only escalate or wait.
 */
export function decide(
  exception: TaskException,
  recorded: RecordedAction[],
  now: Date = new Date(),
): Decision {
  const limit = reworkLimit(exception, recorded)
  if (limit) return limit
  if (exception.ownerOnly) return escalate(exception.evidence)
  const byKind = BY_KIND[exception.kind]
  if (byKind) return byKind(exception, { recorded, now })
  return escalate(`the coordinator has no action for ${exception.kind} yet: ${exception.evidence}`)
}
