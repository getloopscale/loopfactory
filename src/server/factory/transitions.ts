import { TASK_STAGES, type TaskStage } from '../db/schema'
import type { RoutedCode } from '../ingest/decide'
import { ADJUSTMENT_STATES, type AdjustmentState } from '../../shared/overlay'
import type { GuideRefusal } from '../../shared/panel'

/**
 * What happens to a task for every stage it can be in and every event that can reach it, in one place.
 * The panel's actions and the crons ask here whether something is allowed; nothing here reads or writes
 * anything. A new stage or a new event does not compile until every pair it adds has an outcome.
 */

/** What a person asks for in the panel. `retry_from_finding` is a retry from a supervisor finding. */
type PanelEvent =
  | 'review_live'
  | 'approve'
  | 'request_changes'
  | 'merge_base_by_owner'
  | 'withdraw_send_back'
  | 'retry'
  | 'retry_from_finding'
  | 'resolve'
  /** The owner ends a handed-over or failed task as not done, with why (#1732). */
  | 'cancel'
  | 'release'
  /** The owner writes to the task's agent, in `ask` or `guide` mode (`Facts.conversation`). */
  | 'conversation'
  /** The owner opens the stopped agent's own CLI on its kept session, in a terminal. */
  | 'open_terminal'

/**
 * What the factory does with no person asking. `retry_due` is a failure whose time to run again came
 * (`retryAt`), `conflict_rerun` a pull request that conflicts with its base, `integrate` approved work
 * reaching its pull request, `coordinator_send_back` the coordinator sending a handed-over or failed task back to its
 * agent (`coordinator/apply.ts`), `coordinator_merge_base` the coordinator queueing the run that merges the integration
 * branch into a handed-over task's branch with no agent, `coordinator_rerun_checks` the coordinator rerunning the failed GitHub
 * Actions jobs of the pull request's head, `merged_by_person` a person merging the pull request a handoff left,
 * `needs_refinement` the scheduler finding a queued issue not ready to build (`scheduler/apply.ts`),
 * `merge_due` the `merge-task` job taking approved work to its pull request and the integration branch,
 * `run_step` a run recording the stage it reached (`enterRunStage` in `stages.ts`), `run_stopped` and `merge_stopped`
 * a job of one attempt (`run-task` or `resume-task`, and `merge-task`) delivered a second time because the worker that
 * ran it stopped and its lease lapsed (`factory/job-redelivery.ts`).
 */
type AutomaticEvent =
  | 'retry_due'
  | 'conflict_rerun'
  | 'send_back_after_ci'
  | 'coordinator_send_back'
  | 'coordinator_merge_base'
  | 'coordinator_rerun_checks'
  | 'coordinator_answer'
  | 'coordinator_blocked_by'
  | 'hand_over'
  | 'integrate'
  | 'merged_by_person'
  | 'needs_refinement'
  | 'evaluation_due'
  | 'merge_due'
  | 'run_step'
  | 'run_stopped'
  | 'merge_stopped'

/** A delivery from GitHub: the label that hands an issue over, and every intent the event router gives. */
/** A pull request to review is not about a task, so no stage has an outcome for it. */
type WebhookEvent = 'issue_labeled' | Exclude<RoutedCode, 'pull_request_to_review'>

export type TransitionEvent = PanelEvent | AutomaticEvent | WebhookEvent

export type Action =
  | 'review_live'
  | 'approve'
  /** A new run on the branch the agent pushed, with a note as feedback. */
  | 'continue_on_branch'
  /** The owner's note answers the builder's question on the saved checkout. */
  | 'resume_with_changes'
  /** A new run from the integration branch that still carries the note, as a first run does. */
  | 'start_from_integration_branch'
  /** The task's branch is deleted and it runs again from the beginning. */
  | 'start_over'
  | 'resolve'
  | 'release'
  | 'hand_over'
  | 'mark_ready_for_review'
  | 'merge'
  /** GitHub merges the verified commit once the required checks pass. */
  | 'auto_merge'
  | 'read_answer'
  | 'open_follow_up_issue'
  | 're_evaluate_integration'
  | 'cancel'
  /** A person's send-back that has not started is undone: its queued run goes and the stage before it returns. */
  | 'withdraw_send_back'
  /** A person merged the work a handoff left: it is integrated, and goes on to the release like any other. */
  | 'adopt_merge'
  /** The queued run is withdrawn and the task waits for the owner's answer to a question on its issue. */
  | 'ask_owner'
  /** Approved work gets its pull request and is integrated, as the run did once the review approved it. */
  | 'evaluate_approved'
  | 'integrate_approved'
  /** The run records the stage it reached and goes on. */
  | 'record_stage'
  /** The worker of the run or merge stopped half way: the task fails for a person, and nothing runs it again. */
  | 'fail_stopped'
  /** A new run merges the integration branch into the task's branch itself, with no agent, and checks the merge. */
  | 'merge_base'
  /** The failed GitHub Actions jobs of the pull request's head run again; the task itself does not move. */
  | 'rerun_checks'
  /** The factory answers the builder's question on the issue, as a person would. */
  | 'answer'
  /** A `Blocked by` line goes on the issue, naming the open issue the work waits for. */
  | 'block'
  /** The agent's session is resumed in a new sandbox to answer, read-only: nothing it does is pushed. */
  | 'ask_agent'
  | 'message_running_agent'
  /** The message goes to the agent as a send-back: the task returns to `build` through the loop's checks and review. */
  | 'guide_agent'
  /** The agent's CLI is started interactive on its kept session, in a sandbox: nothing it does is pushed. */
  | 'open_terminal'
  /** The overlay is put back to the one before the adjustment, and the adjustment ends `undone` (#1731). */
  | 'undo_adjustment'

export type Outcome =
  | { kind: 'action'; action: Action }
  /** Nothing is done and nobody is told: the event does not concern a task in this state. */
  | { kind: 'ignored'; reason: string }
  /** Somebody asked and is told no, with the reason as it is shown. */
  | { kind: 'refused'; reason: string }

/**
 * What is known of the task when the event arrives. A task row is one of these. A fact that is not given
 * counts as absent: no commit, not a draft, not trusted.
 */
export type Facts = {
  stage: TaskStage
  headSha?: string | null
  mergedSha?: string | null
  resolvedSha?: string | null
  awaitingCiSha?: string | null
  /** GitHub no longer has the task's branch: it never pushed one, or a retry deleted it. */
  branchGone?: boolean
  /** The pull request is a draft, as a handoff leaves it. */
  draft?: boolean
  /** The integration branch requires status checks. */
  checksRequired?: boolean
  /** Those checks already passed on the commit: GitHub calls the pull request clean. */
  checksPassed?: boolean
  /** Whoever wrote the comment or the review is someone the repository trusts. */
  trusted?: boolean
  /** The task waits in `intake` for a run a person asked for with a note, and no run has taken it. */
  sendBackPending?: boolean
  /** Latest question for a waiting send-back. */
  builderQuestion?: {
    origin: string
    answer: string | null
    snapshotId: string | null
  }
  /** How the owner's message is meant: `ask` only reads, `guide` may change the work. No mode counts as `ask`. */
  conversation?: 'ask' | 'guide'
  /** A terminal of this task is open: the one writer a task has. */
  terminalOpen?: boolean
}

type Rule = Outcome | ((task: Facts) => Outcome)

const act = (action: Action): Outcome => ({ kind: 'action', action })
const ignore = (reason: string): Outcome => ({ kind: 'ignored', reason })
const refuse = (reason: string): Outcome => ({ kind: 'refused', reason })

const each = <S extends TaskStage>(stages: readonly S[], rule: Rule) =>
  Object.fromEntries(stages.map((stage) => [stage, rule])) as Record<S, Rule>

/**
 * The stages in which a run is alive, or approved work waits for the `merge-task` job that takes it to the
 * integration branch (`merge`, then `pr`).
 */
export const WORKING = [
  'sandbox',
  'plan',
  'build',
  'push',
  'verify',
  'review',
  'merge',
  'pr',
] as const
/** The stages the supervisor looks at for a run or a merge that stalled or was lost. */
const SUPERVISED = ['intake', ...WORKING] as const

const START_OVER = act('start_over')
/**
 * A task whose work is already in the integration branch (a cancel that came while `merge-task` merged it) is
 * not built a second time when its issue gets the label again (#946).
 */
const ALREADY_IN_INTEGRATION = ignore(
  'the work of this task is already in the integration branch: open a new issue for more',
)
const startOverOnLabel: Rule = (task) => (task.mergedSha ? ALREADY_IN_INTEGRATION : START_OVER)

/** A done task that delivered nothing: its pull request was never merged, and it was not resolved without one. */
const whenNeverMerged =
  (otherwise: Outcome): Rule =>
  (task) =>
    !task.mergedSha && !task.resolvedSha ? START_OVER : otherwise

/** What a person asks of approved work while the factory merges it: nothing, until it is delivered. */
const MERGING = refuse(
  'the reviewer approved this work and the factory is merging it now: wait until it is delivered',
)

const NOT_APPROVED = refuse('only a task with a pull request can be approved')
const approve: Rule = (task) => (task.headSha ? act('approve') : NOT_APPROVED)

const NOT_SENT_BACK = refuse('only a task with a pull request can be sent back')
const ALREADY_INTEGRATED = refuse(
  'this work is already integrated, so there is no pull request to send back: open a new job for what should change',
)
/**
 * The run continues on the task's branch only while GitHub has it. Without it the run would fail on the
 * fetch before any agent read the note (getloopscale/loopfactory#54).
 */
const onBranch = (task: Facts) =>
  act(task.branchGone ? 'start_from_integration_branch' : 'continue_on_branch')
const sendBack: Rule = (task) => (task.mergedSha ? ALREADY_INTEGRATED : onBranch(task))

const AGENT_RUNNING = refuse(
  'the agent of this task is working: wait until it stops, then write to it',
)
/** The builder and the reviewer take a message while they work: it is stored and handed to the pass that runs. */
const LIVE_STAGES = ['build', 'review'] as const
const NOT_GUIDABLE = refuse(
  'a message can guide the agent only of a task that is done or was handed over: ask instead, or answer its question',
)
const GUIDE_ENDED = refuse(
  'this task has ended, so there is no work of it left to guide: ask about it, or open a new job',
)
const GUIDE_MERGED = refuse(
  'this work is already integrated, so guiding the agent would change work that was delivered: ask instead, or open a new job',
)
const GUIDE_NO_BRANCH = refuse(
  'the task has no branch on GitHub to continue: ask instead, or retry the task',
)
/**
 * Each refusal a guide message can get, by a code the panel shows in the owner's language (#1817). The reason
 * text stays the English one the server speaks; the code is what a translation is looked up by.
 */
export const GUIDE_REFUSALS = {
  not_guidable: NOT_GUIDABLE,
  ended: GUIDE_ENDED,
  merged: GUIDE_MERGED,
  no_branch: GUIDE_NO_BRANCH,
  running: AGENT_RUNNING,
  merging: MERGING,
} as const satisfies Record<GuideRefusal, Outcome>
/** A question changes nothing, so it is allowed wherever the agent has stopped; guiding sends the work back. */
const converse =
  (guidable: boolean, notGuidable = NOT_GUIDABLE): Rule =>
  (task) => {
    if (task.conversation !== 'guide') return act('ask_agent')
    if (!guidable) return notGuidable
    if (task.mergedSha || task.resolvedSha) return GUIDE_MERGED
    return task.branchGone ? GUIDE_NO_BRANCH : act('guide_agent')
  }

const TERMINAL_OPEN = refuse(
  'a terminal of this task is already open: close it first, a task has one writer',
)
const NOT_TERMINAL = refuse(
  'a terminal opens only on the agent of a task that waits for an answer, was handed over, is done or failed',
)
/** A terminal is a writer on the session, so it opens only where the agent has stopped and no terminal is open. */
const terminal: Rule = (task) => (task.terminalOpen ? TERMINAL_OPEN : act('open_terminal'))

const NOT_WITHDRAWABLE = refuse('only a send-back that has not started can be withdrawn')
const withdraw: Rule = (task) =>
  task.sendBackPending
    ? act('withdraw_send_back')
    : refuse('this task waits for no send-back of a person that could be withdrawn')

const NOT_RETRIED = refuse(
  'only a failed or handed-over task, or one whose pull request was never merged, can be retried',
)
const NOT_RESOLVED = refuse('only a failed or handed-over task can be resolved another way')

const CANCEL_BY_WITHDRAWING = refuse(
  'a task that is queued, running or waiting for an answer is cancelled by closing its issue or removing the factory label',
)
const NOTHING_TO_CANCEL = refuse('this task is finished: there is nothing left to cancel')

const NOT_RELEASABLE = refuse('only a finished task with a pull request can be released')
const NOT_INTEGRATED = refuse(
  'this work was not integrated: its pull request is still waiting to be merged into the integration branch, so it is not on the pre-release branch',
)
const release: Rule = (task) => {
  // Work resolved with no change anchors a release by its resolving commit, with no pull request of its own.
  if (task.resolvedSha && !task.mergedSha) return act('release')
  if (!task.headSha) return NOT_RELEASABLE
  return task.mergedSha ? act('release') : NOT_INTEGRATED
}

const NOT_RUN_AGAIN = refuse(
  'only a failed task, or one whose pull request was never merged, runs again on its own',
)
/** A failure after the merge: the work is in the integration branch, so running it again would build it twice (#797). */
const INTEGRATED_NOT_RUN_AGAIN = refuse(
  'this work is already integrated, so it does not run again on its own: open a new job for what should change',
)
const unlessIntegrated: Rule = (task) => (task.mergedSha ? INTEGRATED_NOT_RUN_AGAIN : START_OVER)
const NOT_AWAITING_CHECKS = refuse(
  'only work that waits for the repository checks is sent back on its own',
)

const NOT_HANDED_OVER = refuse(
  'the coordinator sends back only a task that was handed over to a person or failed',
)

const NOT_RERUN = refuse(
  'the coordinator reruns the checks only of a task that was handed over, failed, or waits for the repository checks',
)
const NO_CHECKS_TO_RERUN = refuse('this task has no pull request whose checks could be rerun')
const rerunChecks: Rule = (task) => {
  if (task.mergedSha) return ALREADY_INTEGRATED
  return task.headSha ? act('rerun_checks') : NO_CHECKS_TO_RERUN
}

const NOT_ASKING = refuse('only a task that waits for an answer to its question can be answered')
const NOT_BLOCKABLE = refuse(
  'a blocker is recorded only on a task that is queued, waiting, handed over or failed',
)

const NOT_MERGED_INTO = refuse(
  'the coordinator merges the integration branch only into the branch of a handed-over task',
)
/** The merge needs the task's branch on GitHub and a pull request that is not integrated yet. */
const mergeBase: Rule = (task) => {
  if (task.mergedSha) return ALREADY_INTEGRATED
  if (task.branchGone) {
    return refuse('the task has no branch on GitHub to merge the integration branch into')
  }
  return act('merge_base')
}

const NOT_OWNER_MERGEABLE = refuse(
  'the integration branch can be merged only into the branch of a handed-over task, or of one never merged',
)
/** The owner's merge: a handed-over task, or a `done` one whose pull request was never merged nor settled. */
const ownerMergeBase: Rule = (task) =>
  task.mergedSha || task.resolvedSha ? ALREADY_INTEGRATED : mergeBase(task)

const NOBODY_WORKING = ignore(
  'no run is working on this task and nothing of it waits for the repository checks',
)
const RUN_OVER = ignore('the run already ended: the task is not queued or working')
const NOT_AT_ITS_PULL_REQUEST = ignore('only a run that reached its pull request integrates it')
/**
 * GitHub merges no draft, so the draft a handoff left is marked ready first (getloopscale/loopfactory#56).
 * Required checks that already passed leave nothing for auto-merge to wait for, and GitHub refuses it: the
 * pull request is merged at once, like one with no required checks (getloopscale/loopfactory#51).
 */
const integrate: Rule = (task) => {
  if (task.draft) return act('mark_ready_for_review')
  return act(task.checksRequired && !task.checksPassed ? 'auto_merge' : 'merge')
}

const NO_QUESTION = ignore('the task asked no question that a comment could answer')
const NO_OPEN_PULL_REQUEST = ignore('the task has no pull request waiting for a person')
const UNTRUSTED = ignore('it was not written by someone the repository trusts')
const fromTrusted =
  (decide: (task: Facts) => Outcome): Rule =>
  (task) =>
    task.trusted ? decide(task) : UNTRUSTED
/** An open pull request gets the work sent back, as a person does in the panel; integrated work has none. */
const written = fromTrusted((task) =>
  task.mergedSha ? act('open_follow_up_issue') : onBranch(task),
)
/** Somebody wrote on the factory's pull request: a comment, a review, a comment on the diff. */
const WRITTEN_ON_PULL_REQUEST = {
  ...each(['intake', ...WORKING, 'waiting', 'failed', 'cancelled'], NO_OPEN_PULL_REQUEST),
  done: written,
  handoff: written,
  released: fromTrusted(() => act('open_follow_up_issue')),
}

const NOT_AWAITING_CI = ignore('no pull request of this task waits for the repository checks')
const CHECK_COMPLETED = {
  ...each(
    ['intake', ...WORKING, 'waiting', 'released', 'handoff', 'failed', 'cancelled'],
    NOT_AWAITING_CI,
  ),
  done: (task: Facts) => (task.awaitingCiSha ? act('re_evaluate_integration') : NOT_AWAITING_CI),
}

const RUN_ENDED = ignore('its run already ended, and what it left is with a person')
/** The issue no longer asks for the work: it lost the factory label, or it was closed. */
const ISSUE_WITHDRAWN = {
  // A failed task is cancelled too, or it would run again on its own.
  ...each(['intake', ...WORKING, 'waiting', 'failed'], act('cancel')),
  done: RUN_ENDED,
  handoff: RUN_ENDED,
  released: ignore('the work was already released'),
  cancelled: ignore('the task is already cancelled'),
}

const TRANSITIONS: Record<TransitionEvent, Record<TaskStage, Rule>> = {
  approve: {
    ...each(['intake', ...WORKING, 'waiting', 'released', 'failed', 'cancelled'], NOT_APPROVED),
    merge: MERGING,
    done: approve,
    handoff: approve,
  },
  request_changes: {
    ...each(['intake', ...WORKING, 'released', 'cancelled'], NOT_SENT_BACK),
    waiting: ({ mergedSha, resolvedSha, builderQuestion: q }) =>
      !mergedSha && !resolvedSha && q?.origin === 'agent' && q.answer === null && q.snapshotId
        ? act('resume_with_changes')
        : NOT_SENT_BACK,
    merge: MERGING,
    done: sendBack,
    handoff: sendBack,
    // A run that failed after pushing (out of time, a question the sandbox could not wait for) has work
    // on its branch, which a retry would delete.
    failed: sendBack,
  },
  conversation: {
    ...each(
      [
        'intake',
        ...WORKING.filter(
          (stage) => stage !== 'merge' && !(LIVE_STAGES as readonly string[]).includes(stage),
        ),
      ],
      AGENT_RUNNING,
    ),
    ...each([...LIVE_STAGES], act('message_running_agent')),
    merge: MERGING,
    // A task that ended still has what its agent did to be asked about. Nothing there can be guided: the work
    // is released, or was withdrawn.
    released: converse(false, GUIDE_ENDED),
    cancelled: converse(false, GUIDE_ENDED),
    waiting: converse(false),
    failed: converse(false),
    done: converse(true),
    handoff: converse(true),
  },
  review_live: {
    ...each(TASK_STAGES, refuse('only live requests can be reviewed')),
    released: act('review_live'),
  },
  open_terminal: {
    ...each(['intake', ...WORKING], AGENT_RUNNING),
    ...each(['released', 'cancelled'], NOT_TERMINAL),
    waiting: terminal,
    done: terminal,
    handoff: terminal,
    failed: terminal,
  },
  merge_base_by_owner: {
    ...each(
      ['intake', ...WORKING, 'waiting', 'released', 'failed', 'cancelled'],
      NOT_OWNER_MERGEABLE,
    ),
    done: ownerMergeBase,
    handoff: ownerMergeBase,
  },
  withdraw_send_back: {
    ...each(
      [...WORKING, 'waiting', 'done', 'released', 'handoff', 'failed', 'cancelled'],
      NOT_WITHDRAWABLE,
    ),
    intake: withdraw,
  },
  retry: {
    ...each(['intake', ...WORKING, 'waiting', 'released', 'cancelled'], NOT_RETRIED),
    merge: MERGING,
    done: whenNeverMerged(NOT_RETRIED),
    handoff: START_OVER,
    failed: START_OVER,
  },
  retry_from_finding: {
    ...each(SUPERVISED, START_OVER),
    ...each(['waiting', 'released', 'cancelled'], NOT_RETRIED),
    done: whenNeverMerged(NOT_RETRIED),
    handoff: START_OVER,
    failed: START_OVER,
  },
  resolve: {
    ...each(['intake', ...WORKING, 'waiting', 'done', 'released', 'cancelled'], NOT_RESOLVED),
    merge: MERGING,
    handoff: act('resolve'),
    failed: act('resolve'),
  },
  // What a handoff or a failure left is with a person, and the person may decide it will not be done (#1732).
  cancel: {
    ...each(
      ['intake', 'sandbox', 'plan', 'build', 'push', 'verify', 'review', 'waiting'],
      CANCEL_BY_WITHDRAWING,
    ),
    ...each(['merge', 'pr'], MERGING),
    ...each(['done', 'released'], NOTHING_TO_CANCEL),
    cancelled: refuse('this task is already cancelled'),
    handoff: act('cancel'),
    failed: act('cancel'),
  },
  release: {
    ...each(['intake', ...WORKING, 'waiting', 'handoff', 'failed', 'cancelled'], NOT_RELEASABLE),
    merge: MERGING,
    done: release,
    released: refuse('this task was already released'),
  },

  retry_due: {
    ...each(
      ['intake', ...WORKING, 'waiting', 'done', 'released', 'handoff', 'cancelled'],
      NOT_RUN_AGAIN,
    ),
    failed: unlessIntegrated,
  },
  conflict_rerun: {
    ...each(
      ['intake', ...WORKING, 'waiting', 'released', 'handoff', 'failed', 'cancelled'],
      NOT_RUN_AGAIN,
    ),
    done: whenNeverMerged(NOT_RUN_AGAIN),
  },
  send_back_after_ci: {
    ...each(
      ['intake', ...WORKING, 'waiting', 'released', 'handoff', 'failed', 'cancelled'],
      NOT_AWAITING_CHECKS,
    ),
    done: (task) => (task.awaitingCiSha ? act('continue_on_branch') : NOT_AWAITING_CHECKS),
  },
  coordinator_send_back: {
    ...each(['intake', ...WORKING, 'waiting', 'done', 'released', 'cancelled'], NOT_HANDED_OVER),
    handoff: sendBack,
    // A failure of the work itself (checks still red, out of time, no change) continues on its branch.
    failed: sendBack,
  },
  coordinator_merge_base: {
    ...each(
      ['intake', ...WORKING, 'waiting', 'done', 'released', 'failed', 'cancelled'],
      NOT_MERGED_INTO,
    ),
    handoff: mergeBase,
  },
  coordinator_rerun_checks: {
    ...each(['intake', ...WORKING, 'waiting', 'released', 'cancelled'], NOT_RERUN),
    handoff: rerunChecks,
    failed: rerunChecks,
    done: (task) => (task.awaitingCiSha ? rerunChecks(task) : NOT_RERUN),
  },
  coordinator_answer: {
    ...each(
      ['intake', ...WORKING, 'done', 'released', 'handoff', 'failed', 'cancelled'],
      NOT_ASKING,
    ),
    waiting: act('answer'),
  },
  coordinator_blocked_by: {
    ...each([...WORKING, 'done', 'released', 'cancelled'], NOT_BLOCKABLE),
    ...each(['intake', 'waiting', 'handoff', 'failed'], act('block')),
  },
  hand_over: {
    ...each(WORKING, act('hand_over')),
    ...each(['intake', 'waiting', 'released', 'handoff', 'failed', 'cancelled'], NOBODY_WORKING),
    done: (task) => (task.awaitingCiSha ? act('hand_over') : NOBODY_WORKING),
  },
  integrate: {
    ...each(
      ['intake', 'sandbox', 'plan', 'build', 'push', 'verify', 'review', 'merge'],
      NOT_AT_ITS_PULL_REQUEST,
    ),
    pr: integrate,
    ...each(
      ['waiting', 'done', 'released', 'handoff', 'failed', 'cancelled'],
      NOT_AT_ITS_PULL_REQUEST,
    ),
  },
  merged_by_person: {
    ...each(
      ['intake', ...WORKING, 'waiting', 'done', 'released', 'failed', 'cancelled'],
      ignore('only the pull request a handoff left waits for a person to merge it'),
    ),
    handoff: act('adopt_merge'),
  },
  needs_refinement: {
    intake: act('ask_owner'),
    ...each(
      [...WORKING, 'waiting', 'done', 'released', 'handoff', 'failed', 'cancelled'],
      ignore(
        'only a queued task that no run has taken yet is held back for its issue to be refined',
      ),
    ),
  },
  evaluation_due: {
    ...each(
      TASK_STAGES.filter((stage) => stage !== 'pr'),
      ignore('only a pending draft can finish evaluation'),
    ),
    pr: act('evaluate_approved'),
  },
  merge_due: {
    ...each(
      TASK_STAGES.filter((stage) => stage !== 'merge'),
      ignore('only approved work that waits in merge is taken to its pull request'),
    ),
    merge: act('integrate_approved'),
  },
  // Nothing brings a cancelled task back while its run goes on, so the run stops instead of writing over it.
  run_step: {
    ...each(
      TASK_STAGES.filter((stage) => stage !== 'cancelled'),
      act('record_stage'),
    ),
    cancelled: refuse('the task was cancelled: its issue was closed or lost the factory label'),
  },
  // A run that stopped half way left the task queued or in one of its stages; past `review` the merge job owns it.
  run_stopped: {
    ...each(
      ['intake', 'sandbox', 'plan', 'build', 'push', 'verify', 'review'],
      act('fail_stopped'),
    ),
    ...each(['merge', 'pr'], ignore('approved work waits for its merge job, not for the run')),
    ...each(['waiting', 'done', 'released', 'handoff', 'failed', 'cancelled'], RUN_OVER),
  },
  merge_stopped: {
    ...each(['merge', 'pr'], act('fail_stopped')),
    ...each(
      TASK_STAGES.filter((stage) => stage !== 'merge' && stage !== 'pr'),
      ignore("only approved work in merge or at its pull request is the merge job's"),
    ),
  },

  issue_labeled: {
    ...each(
      ['intake', ...WORKING, 'waiting', 'done', 'released'],
      ignore('the issue already has a task that is running or delivered'),
    ),
    handoff: startOverOnLabel,
    failed: startOverOnLabel,
    cancelled: startOverOnLabel,
  },
  issue_comment_created: {
    ...each(
      ['intake', ...WORKING, 'done', 'released', 'handoff', 'failed', 'cancelled'],
      NO_QUESTION,
    ),
    // Whose comment counts as the answer is for what reads it to say (`pickAnswer`).
    waiting: act('read_answer'),
  },
  pull_request_comment_created: WRITTEN_ON_PULL_REQUEST,
  pull_request_review_submitted: WRITTEN_ON_PULL_REQUEST,
  pull_request_review_comment_created: WRITTEN_ON_PULL_REQUEST,
  check_suite_completed: CHECK_COMPLETED,
  check_run_completed: CHECK_COMPLETED,
  issue_unlabeled: ISSUE_WITHDRAWN,
  issue_closed: ISSUE_WITHDRAWN,
  issue_reopened: each(
    TASK_STAGES,
    ignore('reopening an issue asks for nothing: the factory label does'),
  ),
}

export const EVENTS = Object.keys(TRANSITIONS) as TransitionEvent[]

/**
 * The events whose outcome is declared here and read by nothing yet. Their webhook intents are only recorded
 * (`ingest/decide.ts`), and a later step will act on them as this says. What is written on a pull request
 * is wired (`ingest/pull-request.ts`), and so is an issue that was closed or lost the
 * label already cancels its task (`ingest/withdraw.ts`). A run hands its own work over, and the
 * `merge-task` job integrates it where it is (`integrate`, `autoMergeOrMergeable`, `integrate-after-ci`); the table states what
 * those do, and they do not ask it.
 */
export const NOT_WIRED: readonly TransitionEvent[] = [
  'hand_over',
  'integrate',
  'issue_comment_created',
  'check_suite_completed',
  'check_run_completed',
  'issue_reopened',
]

/** What `event` does to a task in this state. */
export function outcome(task: Facts, event: TransitionEvent): Outcome {
  const rule = TRANSITIONS[event][task.stage]
  if (!rule) throw new Error(`no outcome is declared for ${event} on a task in ${task.stage}`)
  return typeof rule === 'function' ? rule(task) : rule
}

/**
 * What a person asks of one overlay adjustment in the panel (#1731). An adjustment is not a task, so its table is
 * keyed on the adjustment's state instead of a stage; every state has an outcome for every event.
 */
export type AdjustmentEvent = 'undo_adjustment'

export const ADJUSTMENT_TRANSITIONS: Record<AdjustmentEvent, Record<AdjustmentState, Outcome>> = {
  undo_adjustment: {
    proposed: refuse('this adjustment was never applied: there is nothing to undo'),
    applied: act('undo_adjustment'),
    kept: act('undo_adjustment'),
    undone: refuse('this adjustment is already undone'),
    refused: refuse('this adjustment was refused and never changed the overlay'),
  },
}

/** What `event` does to an overlay adjustment in this state. */
export function adjustmentOutcome(state: AdjustmentState, event: AdjustmentEvent): Outcome {
  if (!ADJUSTMENT_STATES.includes(state)) throw new Error(`no adjustment is ${String(state)}`)
  return ADJUSTMENT_TRANSITIONS[event][state]
}

/** Every stage in which `event` leads to an action (the given one, when named) for a task with these facts. */
export function stagesWhere(
  event: TransitionEvent,
  task: Omit<Facts, 'stage'>,
  only?: Action,
): TaskStage[] {
  return TASK_STAGES.filter((stage) => {
    const decided = outcome({ ...task, stage }, event)
    return decided.kind === 'action' && (only === undefined || decided.action === only)
  })
}

/**
 * How many times in a row the factory runs a task again on its own: after an environment failure, a
 * conflict with the base, a required check that failed. Past that it is not passing by itself, and the
 * task goes to a person.
 */
export const AUTOMATIC_RETRIES = 3

/**
 * How many automatic runs that only bring the integration branch into the work (a send-back for a conflict, a
 * merge of the base with no agent) are left out of `AUTOMATIC_RETRIES`: they are no failure of the work, and
 * approved work meets them each time the base moves. Past these they count, so a conflict that never resolves
 * still reaches a person.
 */
export const FREE_BASE_RUNS = 6

/** Whether a task that ran `automaticRuns` times since a person last started it may run on its own again. */
export const automaticRunsLeft = (automaticRuns: number): boolean =>
  automaticRuns < AUTOMATIC_RETRIES
