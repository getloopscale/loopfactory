import type { CodeEventWire } from './code'
import type { Persona } from './personas'

import type { SetupSay, SETUP_ACTIONS_EN } from './setup-say'
import type { DoctorSay } from './doctor-say'
import type { LeadTime } from './lead-time'
import type {
  AdjustmentMeasure,
  AdjustmentMode,
  AdjustmentProposer,
  AdjustmentState,
  Overlay,
  OverlayChange,
} from './overlay'

export type { LeadTime, LeadTimeStatus } from './lead-time'

/** What the panel's API returns. The server builds these, the interface reads them. */

export type Stage =
  | 'intake'
  | 'sandbox'
  | 'plan'
  | 'build'
  | 'push'
  | 'verify'
  | 'review'
  | 'waiting'
  | 'merge'
  | 'pr'
  | 'done'
  | 'released'
  | 'handoff'
  | 'failed'
  | 'cancelled'

/** Where a stage sits on the board. */
export type Column =
  | 'queued'
  | 'working'
  | 'waiting'
  | 'retrying'
  | 'merge'
  | 'review'
  | 'released'
  | 'resolved'
  | 'attention'

/** The columns of the board, in order. What each is called is the panel's dictionary, in the owner's language. */
export const COLUMNS: { id: Column }[] = [
  { id: 'queued' },
  { id: 'working' },
  { id: 'waiting' },
  { id: 'retrying' },
  { id: 'merge' },
  { id: 'review' },
  { id: 'released' },
  { id: 'resolved' },
  { id: 'attention' },
]

/**
 * Why a failed task is not waiting for a person: the agent's usage limit, the environment (GitHub, the
 * network, the sandbox), a deploy interruption, an open blocker, or checks that fail on the integration
 * branch too (`base`). The factory retries a deploy interruption immediately and waits for the other
 * conditions to pass. A failure of the work itself stays with a person.
 */
export type Retryable = 'quota' | 'environment' | 'blocked' | 'base' | 'deploy' | null

/**
 * The sandbox provider has no template of the factory's (E2B answers `404: template 'loopfactory-sandbox:4' not
 * found`). Bound to the factory's own template name, so an application failure that says a template of its own
 * is missing is not taken for it.
 */
export const SANDBOX_TEMPLATE_MISSING =
  /\b404: template 'loopfactory-sandbox(?:-browser)?(?::[^']*)?' not found/i

/**
 * The sandbox provider refusing every new sandbox until someone pays: E2B answers `403: team is blocked:
 * credit_exhausted` once the team's credit is gone and `403: team is blocked: spend_limit` past its spending
 * limit, and Vercel `Status code 402` past its plan. Nothing in the work caused it, and no run starts until it
 * ends, so the factory pauses its sandboxes while it lasts (`factory/provider-pause.ts`).
 */
export const SANDBOX_PROVIDER_BLOCKED =
  /\bteam is blocked: (?:credit_exhausted|spend_limit)\b|Status code 402/i

const ENVIRONMENT_PATTERN =
  /Internal Server Error|remote rejected|GitHub answered 5\d\d|\b50[234]\b|\b429\b|ECONN|ETIMEDOUT|ENOTFOUND|socket|fetch failed|out of memory|OOM|heap|is not running|killed \(most likely out of memory|was restarted|usage limit exceeded|spend_limit|timed out after \d+ ms|clone failed|unable to access '[^'\r\n]+':|\bRPC failed\b|\bearly EOF\b|the remote end hung up unexpectedly|GitHub rate limit spent|API rate limit exceeded|Codex login[^:]*(was refused|could not be renewed)/i

/**
 * e2b's `SandboxUnreachableError`: the stream to a command dropped and the probe that followed got no answer
 * either, or the stream dropped and e2b could not tell what became of the sandbox (`its state is unknown`). The
 * provider lost the sandbox; nothing the agent wrote caused it.
 */
const SANDBOX_UNREACHABLE =
  /sandbox could not be reached and its (?:health probe failed|state is unknown)/i

/**
 * E2B refusing a new sandbox because the account already runs as many as it may at once (`Rate limit exceeded,
 * please try again later - you have reached the maximum number of concurrent E2B sandboxes (10)`). The slots
 * free up as other runs end; nothing in the work asked for it.
 */
const SANDBOX_LIMIT = /maximum number of concurrent E2B sandboxes/i

/**
 * e2b ending the stream of a command because the sandbox itself went away (`The sandbox was killed or reached
 * its end of life while the request was in flight`). The provider stopped it; the work did not.
 */
const SANDBOX_ENDED = /sandbox was killed or reached its end of life/i

/**
 * e2b's `SandboxNotRunningError`: the proxy in front of the sandbox no longer knows it (`The sandbox was not found:
 * The sandbox was killed or reached its timeout`). The provider stopped it, or a command went to a sandbox a
 * renewal had already replaced (#1213); the work did not.
 */
const SANDBOX_NOT_FOUND = /sandbox was not found: the sandbox was killed or reached its timeout/i

/**
 * The harness's own install failing (`claude did not install`, `codex did not install`): npm or its download
 * of the native binary, before the agent wrote anything. The same install passes on the next sandbox.
 */
const HARNESS_INSTALL = /\b(claude|codex) did not install\b/i

/**
 * A run whose job lost its lease (`the job lease expired before the run finished`, from `run-task.ts`): the worker
 * stopped renewing it, as when a deploy rebuilds and restarts the workers on a loaded host. The work did not fail;
 * the automatic runs bound how often it is tried again.
 */
const JOB_LEASE_EXPIRED = /\bjob lease expired before the run finished\b/i

/**
 * The trust layer's inline guard could not be reached, or what it decided during a pass could not be read (#1957):
 * the tool calls were refused for the trust layer's outage, not for anything in the work.
 */
const TRUST_GUARD_DOWN =
  /trust layer's guard could not be reached|trust layer's decisions for the pass could not be read/i

/**
 * The trust layer's guard gave no answer the factory reads (`GuardUnreached` in `trust/guard.ts`), so a text was
 * not posted: retried like a GitHub outage (#1956). A post it blocked under a policy is not this one.
 */
const TRUST_GUARD_UNREACHED = /\bthe trust layer's guard was not reached\b/i

/**
 * A post the trust layer's guard blocked under a policy (`GuardBlocked` in `trust/guard.ts`, #1956). Waiting does not
 * change the policy, so it goes to the owner: read before the environment's patterns, so no word of a policy or of
 * the step around it makes it look like an outage.
 */
const TRUST_GUARD_BLOCKED = /\bthe trust layer blocked this post under the policy\b/i

const ENVIRONMENT = {
  test: (error: string) =>
    TRUST_GUARD_DOWN.test(error) ||
    ENVIRONMENT_PATTERN.test(error) ||
    SANDBOX_PROVIDER_BLOCKED.test(error) ||
    SANDBOX_TEMPLATE_MISSING.test(error) ||
    SANDBOX_UNREACHABLE.test(error) ||
    SANDBOX_ENDED.test(error) ||
    SANDBOX_NOT_FOUND.test(error) ||
    HARNESS_INSTALL.test(error) ||
    JOB_LEASE_EXPIRED.test(error) ||
    TRUST_GUARD_UNREACHED.test(error) ||
    SANDBOX_LIMIT.test(error),
}

/**
 * An agent that used all the time a run gives it. Nothing around it failed: a new run of the same issue on
 * the same code stops at the same place and spends the same quota, so it goes to a person, who splits the
 * issue or gives the agent more time. A command of the environment that timed out (a clone, an install) is
 * not this one.
 */
export const AGENT_OUT_OF_TIME = /^the agent did not finish\b.*\btimed out\b/is

/** A run's record that the checks it failed on fail on the integration branch too (#219). */
function failsOnBase(baseRed: unknown): boolean {
  if (typeof baseRed !== 'object' || baseRed === null) return false
  const checks = (baseRed as { checks?: unknown }).checks
  return Array.isArray(checks) && checks.length > 0
}

export const WORKER_STOPPED = 'the worker that ran this job stopped'

/** From the detail the factory recorded when a task failed. */
export function retryableFailure(detail: Record<string, unknown> | null | undefined): Retryable {
  if (!detail) return null
  if (detail.policyBlocked) return null
  if (typeof detail.error === 'string' && TRUST_GUARD_BLOCKED.test(detail.error)) return null
  if (detail.quota === true) return 'quota'
  if (Array.isArray(detail.blockedBy) && detail.blockedBy.length > 0) return 'blocked'
  if (failsOnBase(detail.baseRed)) return 'base'
  if (typeof detail.error !== 'string' || AGENT_OUT_OF_TIME.test(detail.error)) return null
  if (
    detail.error === WORKER_STOPPED &&
    (detail.job === 'run-task' || detail.job === 'resume-task') &&
    typeof detail.deployAttemptId === 'number' &&
    Number.isSafeInteger(detail.deployAttemptId) &&
    detail.deployAttemptId > 0
  )
    return 'deploy'
  return ENVIRONMENT.test(detail.error) ? 'environment' : null
}

/** What a done task left behind, which decides whether a release still has something to carry. */
export type DoneOutcome = { resolved?: boolean; integrated?: boolean }

/**
 * Delivered means integrated and waiting for a release. Approved work that is not integrated yet (its pull request
 * waits for CI, or for a merge that has not happened) is still on its way, in Merge with the merge job and the
 * pull request it opens. A done task resolved with no change (the code already did what
 * the issue asks, or a person resolved it another way) has nothing merged for a release to carry, so it
 * goes to its own column until its resolving commit is on the release branch, when it becomes `released`
 * (`factory/resolved-release.ts`).
 */
export function columnOf(
  stage: Stage,
  retryable: Retryable = null,
  { resolved = false, integrated = false }: DoneOutcome = {},
): Column {
  if (stage === 'failed' && retryable) return 'retrying'
  if (stage === 'done' && resolved && !integrated) return 'resolved'
  if (stage === 'done' && !integrated) return 'merge'
  switch (stage) {
    case 'intake':
      return 'queued'
    case 'waiting':
      return 'waiting'
    // Approved work on its way to the integration branch: waiting for the merge, then at its pull request.
    case 'merge':
    case 'pr':
      return 'merge'
    case 'done':
      return 'review'
    case 'released':
      return 'released'
    case 'handoff':
    case 'failed':
    // The board leaves a cancelled task off (`listTasks`); a card read on its own lands here.
    case 'cancelled':
      return 'attention'
    default:
      return 'working'
  }
}

/**
 * Why a delivered task went back to an earlier stage: its approved pull request conflicted with an integration
 * branch that moved (`base_conflict`), a required check failed on it (`ci_red`), the base failed those checks
 * too and passes them now, so the run only merges it (`base_fixed`), a person asked for changes (`review`), or
 * anything else (`other`).
 */
export const RETURN_REASONS = ['base_conflict', 'ci_red', 'base_fixed', 'review', 'other'] as const
export type ReturnReason = (typeof RETURN_REASONS)[number]

/** A task that left `done` for an earlier stage and has not reached `done` again: why, when, and what it was told. */
export type Returned = { reason: ReturnReason; at: string; note: string | null }

/**
 * What approved work in the Merge column waits for: the merge job (`merging`), its pull request (`opening_pr`), the
 * required checks GitHub merges it after (`waiting_for_checks`), or a merge that has not happened (`awaiting_merge`).
 * Null for a card that is not there: integrated work, or a task in another stage.
 */
export type MergeState = 'merging' | 'opening_pr' | 'waiting_for_checks' | 'awaiting_merge'

export function mergeState(
  card: Pick<TaskCard, 'stage' | 'integrated' | 'waitingForChecks'>,
): MergeState | null {
  if (card.stage === 'merge') return 'merging'
  if (card.stage === 'pr') return 'opening_pr'
  if (card.stage !== 'done' || card.integrated) return null
  return card.waitingForChecks ? 'waiting_for_checks' : 'awaiting_merge'
}

/** How many cards are in each state of the Merge column, for its header. */
export function mergeBreakdown(
  cards: Pick<TaskCard, 'stage' | 'integrated' | 'waitingForChecks'>[],
): Record<MergeState, number> {
  const counts: Record<MergeState, number> = {
    merging: 0,
    opening_pr: 0,
    waiting_for_checks: 0,
    awaiting_merge: 0,
  }
  for (const card of cards) {
    const state = mergeState(card)
    if (state) counts[state] += 1
  }
  return counts
}

export type DeliveryView = {
  id: number
  kind: 'prerelease' | 'release'
  tag: string
  url: string
  sha: string
  actor: string
  at: string
}

export type WatchView = {
  id: number
  sha: string
  tag: string | null
  status: 'watching' | 'reverting' | 'green' | 'red' | 'silent'
  revertUrl: string | null
  detail: string | null
  startedAt: string
  endedAt: string | null
  /** A person said they dealt with a red main. */
  acknowledged: boolean
}

export type RunView = {
  skills?: import('./skills').SkillOrigin[] | null
  id: number
  role: 'builder' | 'planner' | 'reviewer' | 'merger' | 'security' | 'lens' | 'code'
  harness: string
  /** The model and effort the pass ran with, null when it is unknown (not configured and not reported). */
  model: string | null
  effort: string | null
  /** Null for an agent that reports no tokens. */
  tokensIn: number | null
  tokensOut: number | null
  attempt: number
  /** Empty for an agent that does not report a cost. */
  costUsd: number | null
  durationMs: number
  ok: boolean
  quota: boolean
  /** The pass answered a message of the owner. */
  conversation?: boolean
  /** The `seq` range of the task's transcript the pass wrote (inclusive); null for a pass recorded before it was kept. */
  eventFrom?: number | null
  eventTo?: number | null
  at: string
}

/** What the owner wrote to a task's agent, and what came back. */
export type MessageView = {
  id: number
  author: string
  mode: 'ask' | 'guide'
  text: string
  delivery: 'pending' | 'delivered' | 'failed'
  /** Why the delivery failed. */
  reason: string | null
  answer: string | null
  costUsd: number | null
  at: string
  answeredAt: string | null
}

/** Longest message the owner may send to an agent. */
export const MESSAGE_MAX = 4000

export type FindingView = {
  id: number
  kind: 'stalled' | 'orphaned'
  subject:
    | 'run'
    | 'queued_run'
    | 'queue'
    | 'answer_resume'
    | 'snapshot'
    | 'revert'
    | 'back_merge'
    | 'handoff_merge'
    | 'review_send_back'
  taskId: number | null
  taskTitle: string | null
  ref: string | null
  detail: string
  firstSeenAt: string
  lastSeenAt: string
}

export type CostGroup = {
  harness: string
  role: 'builder' | 'planner' | 'reviewer' | 'merger' | 'security' | 'lens' | 'code'
  runs: number
  /** How many of them reported a cost, since some agents report none. */
  reportedRuns: number
  costUsd: number
  avgDurationMs: number
  failed: number
  quota: number
}

/**
 * Where an indicator's latest day stands: no baseline yet, inside its band, or the strongest tier of the
 * rules it broke (`log`, `show`, `act`).
 */
export type MetricBand = 'no_baseline' | 'in_band' | 'log' | 'show' | 'act'

/** The latest day of one indicator for one repository, or for all of them when `repository` is `*`. */
export type MetricRow = {
  metric: string
  label: string
  unit: 'share' | 'count' | 'minutes' | 'hours' | 'usd'
  worse: 'up' | 'down'
  repository: string
  day: string
  value: number
  samples: number
  /** The baseline, when there are enough days before the latest ones to make one. */
  mean: number | null
  sd: number | null
  band: MetricBand
  rules: string[]
}

/** A rule an indicator broke that the owner should see: shown on the panel, or filed as an issue. */
export type MetricSignalView = {
  metric: string
  label: string
  repository: string
  day: string
  rule: string
  tier: 'show' | 'act'
  value: number
  mean: number
  sd: number
  issueUrl: string | null
  error: string | null
}

export type MetricsReport = {
  rows: MetricRow[]
  signals: MetricSignalView[]
  /**
   * Tasks that ran a builder session because of a conflict with the integration branch (#227), in the last 14
   * days and in the 14 before: the comparison the issue asks for once merge-only retries are live.
   */
  conflictSessions?: { last14Days: number; previous14Days: number }
}

/** How fast the factory delivers right now, measured live rather than by the daily indicators. */
export type PulseReport = {
  /** Tasks delivered (their last `done`) in the last hour, and in the last 24 hours. */
  deliveredLastHour: number
  deliveredLast24Hours: number
  /** The median lead time, entering to delivery, of the tasks delivered in the last 24 hours; null with none. */
  leadTimeP50Minutes: number | null
  /** Tasks waiting in the queue, and tasks a run is working on. */
  queued: number
  working: number
}

// An actual refusal takes precedence over the account snapshot, even above the minimum.
export function openRouterFinding(report: HealthReport | undefined) {
  const item = report?.openRouter
  return item &&
    item.status !== 'ok' &&
    !report?.assistProviders?.some((r) => r.provider === 'openrouter')
    ? item
    : undefined
}

export const OPENROUTER_CREDITS = 'https://openrouter.ai/settings/credits'

export type HealthReport = {
  cost: {
    last24HoursUsd: number
    last7DaysUsd: number
    totalUsd: number
    /** Tasks that spent anything, and what one costs on average. */
    tasks: number
    avgPerTaskUsd: number
    groups: CostGroup[]
  }
  findings: FindingView[]
  /**
   * The assistants' model providers refusing their calls, one per provider however often it refused, oldest first;
   * empty while they answer.
   */
  assistProviders: AssistProviderRefusal[]
  /** A proactive diagnosis, independent of recorded refusals. */
  openRouter?: DoctorItem
  /**
   * The newest decisions of the `self-deploy` cron (#1188), newest first: the deploys of production to a release,
   * and why a release was not deployed.
   */
  servedCommit: string | null
  selfDeploys: SelfDeployView[]
}

/** What a decision of the `self-deploy` cron became (`ATTEMPT_OUTCOMES` in `server/self-deploy/decide.ts`). */
export type SelfDeployOutcome =
  | 'gate_passed'
  | 'gate_failed'
  | 'read_failed'
  | 'blocked'
  | 'waiting'
  | 'trial'
  | 'deploying'
  | 'deployed'
  | 'rolled_back'
  | 'failed'

/** One decision of the `self-deploy` cron about a release of the factory. */
export type SelfDeployView = {
  id: number
  tag: string
  mode: 'trial' | 'auto'
  outcome: SelfDeployOutcome
  reason: string
  /** The commit production served when it was decided, the tag's commit, and what production served after. */
  commitBefore: string | null
  commitTarget: string
  commitAfter: string | null
  at: string
  endedAt: string | null
}

/** Why a provider refused: the account has no credit, or the key itself is refused (HTTP 401). */
export type AssistRefusalReason = 'credit' | 'auth'

/**
 * A model provider of the panel's assistants refusing their calls (`factory/assist-provider.ts`). Only this
 * classification is kept: never the provider's answer, which can carry account data.
 */
export type AssistProviderRefusal = {
  provider: string
  reason: AssistRefusalReason
  /** When the refusals started, and when the latest one came. */
  since: string
  lastAt: string
  /** The assistants it refused, by name; one built without a name is not listed. */
  assistants: string[]
}

export type CiState = 'running' | 'passed' | 'failed'

/**
 * The GitHub checks of the pull request's head, as the factory last read them (not the sandbox's checks).
 * `done` of `total` is how many of the checks known at that read had finished.
 */
export type PullRequestCi = {
  state: CiState
  done: number
  total: number
  /** The names of the checks that failed, in the order GitHub listed them. */
  failed: string[]
  checks: { name: string; state: CiState; url: string | null }[]
}

/**
 * What the Cockpit reads (`GET /api/panel/tasks?delivered=N`): every task still on the line, the latest N
 * delivered ones, and how many tasks were delivered in all (#1967).
 */
export type CockpitTasks = { tasks: TaskCard[]; deliveredTotal: number }

export type TaskCard = {
  id: number
  repository: string
  issueNumber: number
  /** What a person reads for an item that is not a GitHub issue (`ENG-12`); its `issueNumber` is a local ordinal. */
  displayIdentifier?: string | null
  title: string
  stage: Stage
  column: Column
  pullRequestUrl: string | null
  headSha: string | null
  costUsd: number
  /** The attempt of the current run the checks last ran in, as the timeline labels it: how many attempts the task has used. */
  attempts: number
  createdAt: string
  /** The last time anything happened to the task. */
  updatedAt: string
  /**
   * From entering the factory to the delivery, or to now while it is not delivered, against the repository's
   * limits. Null for a cancelled task, which has no delivery to count to.
   */
  leadTime: LeadTime | null
  /** Whether a person approved the commit the pull request is at. */
  approved: boolean
  /** The pull request was merged into the integration branch, so it is on the pre-release branch too. */
  integrated: boolean
  /**
   * The pull request waits for the integration branch's required checks: GitHub merges it once they pass,
   * and the factory finishes the integration then. It is not a merge GitHub refused.
   */
  waitingForChecks: boolean
  /**
   * The pull request is open and ready in a repository that keeps the merge (`delivery: 'pull_request'`, #1550): the
   * factory merges nothing, and integrates the task once someone else merges it.
   */
  waitingForMerge?: boolean
  /** The state of the pull request's GitHub checks; null or absent when it has no pull request or no check reported. */
  ci?: PullRequestCi | null
  /**
   * The task waits because the required checks it failed fail on the head of the integration branch too:
   * which checks, on which branch, and since when. Null when nothing holds it.
   */
  waitingOnBase: { branch: string; checks: string[]; since: string } | null
  /** The size of the change at the reviewed commit; absent for a task whose change was not measured (#474). */
  change?: { added: number; removed: number; files: number } | null
  /** The risk of the change at the reviewed commit, with the reasons; absent for a task from before it was recorded (#470). */
  risk?: RiskAssessment | null
  /**
   * The task went back from `done` to an earlier stage and has not reached `done` again: why, when and the note
   * the run was given. Null for a task that never left `done`, or that reached it again.
   */
  returned: Returned | null
  /** Where a queued task stands in the line of runs and why the scheduler put it there; null once it left `intake`. */
  queue: QueueView | null
  /**
   * The evaluation of the task's held agent configuration (`evaluate-change`): running since when, or waiting at
   * which place behind the other evaluations. Null or absent when no evaluation of it is live.
   */
  evaluation?: EvaluationView | null
  /**
   * Delivered without a pull request: the agent changed nothing, the checks passed at the commit and the
   * reviewer confirmed the code already does what the issue asks. The factory closed the issue.
   */
  resolved: boolean
  /** A failed task the factory will run again by itself once a limit or an outage has passed. */
  retryable: Retryable
  /** When the factory runs it again on its own, set exactly when `retryable` is. */
  retryAt: string | null
  /** The factory's delivery of the commit the pull request is at, if it made one. */
  preRelease: { tag: string; url: string } | null
  release: { tag: string; url: string } | null
  /** The default branch went red after this task's release and nobody has dealt with it yet. */
  mainRed: boolean
  /**
   * A release of this task that waits for the release branch's required checks, or the last one that was
   * refused, while the task is not released. Null when none waited, or once one merged.
   */
  releaseWait: ReleaseWaitView | null
  /** What works on the task right now, while it plans, builds, runs its checks or is reviewed; null otherwise. */
  working: AgentStep | null
  /** The agent that planned, built or reviewed the task last; null before any did. */
  lastAgent: AgentSeen | null
  /** The labels the item had when it reached the factory, without the one that asks for the work; absent on a card built without them. */
  labels?: string[]
  /** Who opened the item: a person, the factory itself (a plan, a follow-up, a proposal) or Linear. */
  origin?: CardOrigin
  /** How many checks passed on the commit the task is at; null when none ran there. */
  checks?: CardChecks | null
}

export type CardOrigin = 'person' | 'factory' | 'linear'

export type CardChecks = { passed: number; total: number }

/** An agent by the name the factory knows it by (`claude-code`, `codex`, ...), and the model it ran with. */
export type AgentSeen = {
  agent: string
  /** The model the stage recorded, else the one the agent's last pass on the task reported; null with neither. */
  model: string | null
}

/**
 * One step of a running task: an agent planning, building, fixing what a review or the checks found, or
 * reviewing, with the attempt (the round, for a review); or the factory running the checks, with no agent.
 */
export type AgentStep =
  | (AgentSeen & {
      step: 'planning' | 'building' | 'fixing' | 'reviewing' | 'securing'
      attempt: number
    })
  | { step: 'checks'; checks: string[] }

/** A queued task's place in the line of runs, the reasons for it, and whether its issue is ready to build. */
export type QueueView = {
  /** Its place among the queued runs the worker serves, from 1; null while its run is held, not due or gone. */
  position: number | null
  /** What the scheduler last read of its issue to place it; null before it placed the task. */
  reasons: { priority: number | null; bug: boolean; unblocks: number } | null
  /** The scheduler's verdict on the issue, when it judged it. */
  readiness: { verdict: 'ready' | 'needs_refinement' | 'blocked'; missing: string } | null
  /**
   * Why its run does not start, from an open finding of the supervisor: its own queued run, or the queue of its
   * repository (#2026). Absent while nothing is found, and from an older server.
   */
  stalled?: string
}

/**
 * An evaluation of held configuration (#1968): running, since its first lease, or waiting at a place from 1 among
 * the evaluations not yet started. Evaluations run one at a time, so place 1 runs once the running one ends.
 */
export type EvaluationView =
  { state: 'running'; since: string } | { state: 'waiting'; position: number }

/** A release that waits for the release branch's required checks, or why it did not happen. */
export type ReleaseWaitView = {
  status: 'waiting' | 'refused'
  pullRequestUrl: string
  /** The checks the release branch required when the release was asked for. */
  checks: string[]
  /** Why a refused release did not happen. */
  reason: string | null
}

export type TimelineEvent = {
  id: number
  stage: Stage
  at: string
  detail: Record<string, unknown> | null
}

/** Whether the tests a head adds depend on the change, as the factory found it by running them on the base (#550). */
export type TestProofView = {
  id: number
  sha: string
  outcome: 'proven' | 'unproven' | 'no_tests' | 'not_run'
  /** The check that failed on the base, or why the step could not run. */
  detail: string | null
  files: string[]
  at: string
}

export type EvidenceView = {
  id: number
  name: string
  command: string
  sha: string
  passed: boolean
  exitCode: number
  timedOut: boolean
  durationMs: number
  output: string
  /** Declared files that were not stored, and why. */
  omitted: string[]
  /** The files the check wrote at its declared paths, kept for the commit; each is served only as an inert file. */
  artifacts: ArtifactView[]
  at: string
}

export type ArtifactView = {
  id: number
  path: string
  contentType: string
  sizeBytes: number
}

export type ReviewView = {
  id: number
  round: number
  sha: string
  reviewer: string
  verdict: 'approve' | 'changes' | 'invalid'
  summary: string
  findings: { severity: string; file?: string; issue: string }[]
  at: string
}

/**
 * One round of the security review of approved work (#457): the commit it read, what it found and whether the work
 * went on to `merge`, back to the builder or to a person. It is recorded on the `review` stage.
 */
export type SecurityReviewView = {
  id: number
  round: number
  sha: string
  harness: string | null
  model: string | null
  effort: string | null
  verdict: 'approve' | 'changes' | 'invalid'
  outcome: 'pass' | 'rework' | 'handoff'
  summary: string
  findings: { severity: string; file?: string; issue: string }[]
  at: string
}

/** A plan the builder wrote before it changed anything; the latest one is what the reviewer measured by. */
export type ChangePlanView = {
  id: number
  baseSha: string
  harness: string
  /** Absent in a plan stored before the acceptance list existed. */
  acceptance?: { id: string; statement: string; evidence: string }[]
  files: { path: string; why: string }[]
  order: string[]
  risks: string[]
  proof: string[]
  outOfScope: string[]
  at: string
}

export type QuestionView = {
  id: number
  body: string
  askedAt: string
  answer: string | null
  answeredBy: string | null
  answeredAt: string | null
}

export type DecisionView = {
  id: number
  kind:
    'approve' | 'request_changes' | 'withdrawn' | 'retry' | 'release' | 'would_release' | 'resolve'
  sha: string | null
  note: string
  at: string
}

/** One decision of the coordinator, as the panel shows it. */
export type CoordinatorActionView = {
  id: number
  taskId: number
  /** The task it belongs to, for the list across tasks. */
  repository: string
  issueNumber: number
  displayIdentifier?: string | null
  title: string
  exceptionKind: string
  action: string
  outcome: 'applied' | 'trial' | 'refused' | 'failed' | 'escalated' | 'deferred'
  reason: string
  /** What a model drafted, as text, or null when nothing was. */
  draft: string | null
  at: string
}

/** Whether the owner may open the agent's own CLI on the session a role kept, and why not when it may not. */
export type TerminalView = {
  role: 'builder' | 'reviewer' | 'merger'
  engine: string
  available: boolean
  reason?: string
}

export type TaskDetail = {
  task: TaskCard
  /** A send-back of the owner waits in `intake` and can still be withdrawn. */
  sendBackPending?: boolean
  /** A change note can answer this builder question and resume the saved run. */
  sendBackQuestionId?: number
  timeline: TimelineEvent[]
  evidence: EvidenceView[]
  /** The outcome of the test proof of each head, oldest first; none when the step is off. */
  testProofs?: TestProofView[]
  reviews: ReviewView[]
  /** The security review of each approval, oldest first. */
  securityReviews: SecurityReviewView[]
  /** Oldest first. */
  plans: ChangePlanView[]
  questions: QuestionView[]
  decisions: DecisionView[]
  /** Newest first. */
  coordinatorActions: CoordinatorActionView[]
  deliveries: DeliveryView[]
  watches: WatchView[]
  runs: RunView[]
  /** What the owner wrote to the task's agent, oldest first. */
  messages: MessageView[]
  /** The kept sessions a terminal could open on, one per role. */
  terminals?: TerminalView[]
  /** Whether a message may guide the agent now, as `transitions.ts` says. No answer counts as available. */
  guide?: GuideView
  /**
   * The task's session in LoopTrace's console, when `FACTORY_TRACE_UI_URL` is set (#1898). Missing from an older
   * server.
   */
  traceSessionUrl?: string | null
}

/** One file a task's pull request changes. `patch` is missing for a binary file or one too large to show. */
export type DiffFile = {
  path: string
  status: string
  previousPath?: string
  additions: number
  deletions: number
  patch?: string
}

/** What a task's pull request changes; `truncated` when it changes more files than the ones listed. */
export type TaskDiff =
  | { state: 'no_pull_request' }
  | { state: 'ready'; pullRequestUrl: string; files: DiffFile[]; truncated: boolean }

/** Which refusal a guide message gets, so the panel says it in the owner's language (#1817). */
export type GuideRefusal = 'not_guidable' | 'ended' | 'merged' | 'no_branch' | 'running' | 'merging'

/**
 * Whether the conversation box may offer `guide`, and why not: `why` names the refusal, `reason` is the server's
 * English text, shown only when `why` is missing (an older server).
 */
export type GuideView = { available: boolean; reason?: string; why?: GuideRefusal }

/**
 * What `GET /api/panel/inbox` answers: the tasks that wait for a person, and the assistants a provider refuses the
 * key of (#1137), which wait for the owner as much and belong to no task.
 */
export type InboxReport = {
  items: InboxItem[]
  alerts: AssistProviderRefusal[]
  /**
   * The repositories whose due runs no worker takes, no run having started anywhere (#1253): an open `queue` finding
   * of the supervisor, which waits for the owner to look at the workers. Missing from an older server.
   */
  queues?: QueueAlert[]
}

/** A queue whose due runs nobody starts, as the supervisor's open finding says. */
export type QueueAlert = {
  repository: string
  /** The task of the run that waited longest. */
  taskId: number | null
  detail: string
  since: string
}

/** What the inbox lists: a task that waits for a person, and why. */
export type InboxItem = {
  task: TaskCard
  kind: 'question' | 'review' | 'handoff' | 'failed' | 'main_red'
  /** One line that says what is wanted. */
  summary: string
  /** Why the coordinator escalated the task, when it did. */
  coordinatorReason?: string | null
  at: string
  /** The checks that failed in the task's latest verification (#1593). Missing from an older server. */
  failedChecks?: FailedCheckView[]
}

/** A check that failed, as the inbox says it: what ran, how it ended and the lines that say why. */
export type FailedCheckView = {
  name: string
  command: string
  exitCode: number
  timedOut: boolean
  excerpt: string
}

/** One step of an agent at work: what it said, a tool it called, what came back. */
export type TranscriptEvent = {
  /** The order of the step within the task, across every run of its agents. */
  seq: number
  role: 'builder' | 'reviewer' | 'merger'
  attempt: number
  /** `enforcement`: a tool call the trust layer refused, shown as a note of its own. */
  kind: 'message' | 'tool_use' | 'tool_result' | 'cost' | 'error' | 'enforcement'
  tool: string | null
  content: string
  at: string
}

/** A page of a task's transcript, oldest first. `more` says there are steps after the last one. */
export type TranscriptPage = { events: TranscriptEvent[]; more: boolean }

/** Sent over the event stream: a task entered a stage, or one of its agents took a step. */
export type StreamEvent =
  | { type: 'stage'; taskId: number; stage: Stage; at: string }
  | { type: 'agent'; taskId: number; event: TranscriptEvent }
  | { type: 'code'; sessionId: string; event: CodeEventWire }

export type RiskLevel = 'low' | 'medium' | 'high'

/** The risk of the change on one reviewed commit (#470), with the reasons. Recorded and shown; nothing acts on it. */
export type RiskAssessment = { sha: string; level: RiskLevel; reasons: string[] }

/**
 * How a repository takes approved work (#1550): `integrate` merges it into the integration branch, promotes it and
 * tags it; `pull_request` opens the pull request against the configured base and stops, for an owner who keeps the merge.
 */
export const REPOSITORY_DELIVERIES = ['integrate', 'pull_request'] as const
export type RepositoryDelivery = (typeof REPOSITORY_DELIVERIES)[number]

export type RepositoryView = {
  fullName: string
  private: boolean
  defaultBranch: string
  /** False for a repository the owner enabled that the GitHub App no longer reaches. */
  reachable: boolean
  enabled: boolean
  checks: { name: string; command: string; artifacts?: string[] }[] | null
  /** Commands that rewrite files before each round of checks. */
  fixes: string[]
  /** The lines `high: <glob>` / `medium: <glob>` that mark risky paths; empty means the defaults. */
  riskPatterns: string[]
  egress: string[]
  /** The branch work starts from and pull requests target; null means the default branch. */
  baseBranch: string | null
  /** The branch a release lands on; null means the default branch. */
  releaseBranch: string | null
  /** The Linear team whose labelled items become this repository's tasks, and the label that asks for work. */
  linearTeamId: string | null
  linearLabel: string | null
  /** False when the agent decides what is unclear instead of asking on the issue. */
  askQuestions: boolean
  /** Whether the reviewer reads pull requests the factory did not open, by authors with write access. */
  reviewExternalPulls: boolean
  harness: string | null
  reviewer: string | null
  releaseMode: 'manual' | 'trial' | 'auto' | null
  /**
   * How approved work is delivered: `integrate` (the factory merges, promotes and tags) or `pull_request` (it opens
   * the pull request and stops; the repository's owner merges it).
   */
  delivery: RepositoryDelivery
  /** How long a run may last, in minutes; null means the factory's default. */
  runLimitMinutes: number | null
  /**
   * The author of every commit the factory makes in this repository; null means the App's bot. The App stays
   * committer either way.
   */
  commitAuthor: { name: string; email: string } | null
  /** The sandbox image the repository's runs start from. */
  sandboxImage: 'default' | 'browser' | 'go'
  /** From this many minutes of lead time a task is at risk; null means the factory's default. */
  leadTimeAtRiskMinutes: number | null
  /** From this many minutes of lead time a task is overdue; null means the factory's default. */
  leadTimeOverdueMinutes: number | null
  /** The commit of the integration branch the proven checks passed on; null when none was proven. */
  checksProvenSha: string | null
  /** The names of the saved checks that no proof ran: the owner typed them, and the first task tries them. */
  unprovenChecks: string[]
  /** The last proof of proposed checks, running or finished; null when none was asked for. */
  checksProof: ChecksProof | null
  /**
   * The checks run on the merge of the work with the integration branch, after the checks above. Empty
   * means none: the merge is held to the development checks only.
   */
  integrationChecks: { name: string; command: string; artifacts?: string[] }[]
  /** The commit of the integration branch the proven integration checks passed on; null when none was. */
  integrationChecksProvenSha: string | null
  /** The names of the saved integration checks that no proof ran. */
  unprovenIntegrationChecks: string[]
  /** The last proof of proposed integration checks, running or finished; null when none was asked for. */
  integrationChecksProof: ChecksProof | null
}

/**
 * Which list of a repository a proof is for: `checks` run on every commit of the work, `integration` on
 * the merge of the work with the integration branch.
 */
export type ProofKind = 'checks' | 'integration'

/**
 * How one proposed check did on the head of the integration branch. `too_slow` is a check that was still
 * running at its time limit: it did not fail, and no run could wait for it either.
 */
export type ProvenCheck = {
  name: string
  command: string
  status: 'passed' | 'failed' | 'too_slow'
  exitCode: number
  durationMs: number
  /** The tail of what the command printed. */
  output: string
}

/**
 * One proof of proposed checks, from the request to its end. `proving` has no results yet; `done` has one
 * for each check, and `saved` names the ones that passed and were stored; `failed` is a proof that could
 * not run (no sandbox, no clone), with the reason.
 */
export type ChecksProof = {
  fullName: string
  kind: ProofKind
  /** Run all effective checks on the integration head without adopting any results. */
  verifyOnly?: boolean
  status: 'proving' | 'done' | 'failed'
  /** When it was asked for. */
  at: string
  /** What was proposed. */
  checks: { name: string; command: string }[]
  /** The commit the checks ran on; null until the sandbox has the repository. */
  sha: string | null
  /** How long one check may take in a run, which is what `too_slow` was measured against. */
  limitMs: number
  results: ProvenCheck[]
  saved: string[]
  error: string | null
  /**
   * How the repository's own checks did, run first so the integration checks find the project installed.
   * Only an integration proof has them; they are shown and never saved, and decide nothing.
   */
  setup?: ProvenCheck[]
}

/** The sandbox providers the factory can run on. */
export const SANDBOX_PROVIDERS = ['vercel', 'docker', 'e2b'] as const
export type SandboxProviderName = (typeof SANDBOX_PROVIDERS)[number]

/**
 * What the last completed proof of a repository's checks found on one sandbox provider: the commit, and the
 * names of the checks that passed and of those that did not (failed or too slow).
 */
export type ProviderProof = { at: string; sha: string | null; passed: string[]; failed: string[] }

/** The last completed proof of the checks on each provider; a provider with no entry was never tried. */
export type ProviderProofs = Partial<Record<SandboxProviderName, ProviderProof>>

/** A proof as a repository's row keeps it: one stored before proofs had a kind has none, and is of `checks`. */
export type StoredProof = Omit<ChecksProof, 'kind'> & {
  kind?: ProofKind
  /** The latest non-adopting run, kept apart from the proposal the doctor compares with providers. */
  verification?: ChecksProof
}

/** What saving a repository answers with. */
export type RepositorySaved = {
  fullName: string
  /** The doctor's report, when the save enabled the repository. */
  doctor?: DoctorReport
  /** The names of the saved checks that no proof ran. */
  unprovenChecks: string[]
  /** The names of the saved integration checks that no proof ran. */
  unprovenIntegrationChecks: string[]
}

/** A project's `.factory/setup.json` on its default branch, and which of its domains wait for the owner. */
export type RecipeView = {
  fullName: string
  recipe: {
    install?: string
    checks?: { name: string; command: string }[]
    egress: string[]
  } | null
  /** Domains the recipe asks for that the sandbox does not reach until the owner approves them. */
  pending: string[]
  approved: string[]
  /** Why the recipe cannot be used; a run fails with the same reason. */
  problem: string | null
}

/** One diagnosis of the repository doctor. */
export type DoctorItemId =
  | 'issues_disabled'
  | 'app_access'
  | 'app_events'
  | 'branches'
  | 'label'
  | 'auto_merge'
  | 'merge_queue'
  | 'ci_silent'
  | 'checks_parity'
  | 'publish_mode'
  | 'recipe'
  | 'sandbox'
  | 'provider_checks'
  | 'security_model'
  | 'assistant_provider'
  | 'looptrace'
  | 'trust'
  | 'trust_events'
  | 'trust_guard'
  | 'agent_guide'
  | 'lockfile'
  | 'test_entry'
  | 'watch_monitor'

/** `operation`: whether the factory can work on the repository. `codebase`: whether its code gives an agent what it needs. */
export type DoctorFamily = 'operation' | 'codebase'

/**
 * What the doctor found about one thing a repository needs. `blocked` stops work, `warn` does not, and
 * `unknown` is something the doctor could not read: its cause says what it tried, and it is never `ok`.
 */
export type DoctorItem = {
  id: DoctorItemId
  /** Unset on a report stored before families existed, which the panel reads as `operation`. */
  family?: DoctorFamily
  status: 'ok' | 'warn' | 'blocked' | 'unknown'
  /** What is wrong, or what was found to be fine, in one sentence. */
  cause: string
  /** The exact repair; empty when there is nothing to repair. */
  repair: string
  /** Where the repair is made: a page on GitHub, or a path of the panel. */
  link?: string
  /** Whether the factory can make the repair itself. */
  canRepair: boolean
  /** The code and values of the two sentences, for an item that is not fine: the panel translates from it. */
  say?: DoctorSay
}

/** How a repository publishes a release: its own changesets workflow, a workflow that runs on a tag, or nothing. */
export type PublishMode = 'changesets' | 'tag' | 'none'

/** The last examination of a repository. `publishMode` is null when it could not be read. */
export type DoctorReport = {
  fullName: string
  at: string
  items: DoctorItem[]
  /** Unproven commands inferred from the integration branch, when available. */
  suggestedChecks?: { name: string; command: string }[]
  publishMode: PublishMode | null
}

export type RepositoriesView = {
  repositories: RepositoryView[]
  /** The agents the owner can pick for a repository. */
  agents: string[]
  /** Where GitHub lets the owner install the App on another account. */
  installUrl: string | null
  /** The accounts the App is installed on, each with the page where its repositories are chosen. */
  installations: { account: string; selection: 'all' | 'selected'; url: string }[]
  /** The account that owns the App. A private App can only be installed by it. */
  owner: string | null
  /** Set when GitHub could not be asked, so the list is only what is already saved. */
  error: string | null
  /**
   * Set when the factory has no GitHub App to ask (`GITHUB_APP_ID` or `GITHUB_APP_PRIVATE_KEY_PATH` unset): the list
   * is empty and the owner is sent to Setup.
   */
  notConfigured?: 'github_app'
}

export type PlanItemView = {
  id: number
  position: number
  title: string
  body: string
  selected: boolean
  issueNumber: number | null
  issueUrl: string | null
  started: boolean
}

export type PlanView = {
  id: number
  repository: string
  goal: string
  status: 'planning' | 'ready' | 'failed' | 'created'
  summary: string
  error: string | null
  costUsd: number
  milestoneNumber: number | null
  createdAt: string
  items: PlanItemView[]
}

export const KEY_PROVIDERS = ['e2b', 'vercel', 'openrouter', 'anthropic', 'openai'] as const
export type KeyProvider = (typeof KEY_PROVIDERS)[number]
export type TemplateProgress = 'queued' | 'default' | 'browser' | 'failed'
export type ProviderAccount = {
  provider: KeyProvider
  lastFour?: string
  setAt?: string
  progress?: TemplateProgress
}
export type AccountResult =
  | { state: 'saved' | 'queued' | 'unavailable' | 'failed' | 'projectMissing' }
  | { state: 'refused'; status: number; said?: string }

export type SetupItem = {
  account?: ProviderAccount
  id: string
  label: string
  status: 'ok' | 'warn' | 'missing'
  detail: string
  say?: SetupSay
  cliMissing?: 'configured' | 'default'
  /** Where to go to fix it, when the fix is a page on GitHub or here. */
  link?: { label: string; href: string; action?: keyof typeof SETUP_ACTIONS_EN }
}

export type SetupReport = { ready: boolean; items: SetupItem[] }

/** The newest delivery GitHub made for a repository, as the last step of the onboarding reads it. */
export type WebhookDeliveryView = { delivery: { event: string; receivedAt: string } | null }

/** A conversation as the side menu lists it. */
export type ChatSummary = {
  id: string
  title: string
  pinned: boolean
  model: ChatModel
  updatedAt: string
}

/** Which agent answers: the OpenRouter one, or the one that uses the owner's ChatGPT (Codex) subscription. */
export type ChatModel = 'openrouter' | 'codex'

/** The model behind each choice of the picker, for the chat and for the guides of the pages, as the owner reads it. */
export type ChatModels = Record<'chat' | 'guide', Record<ChatModel, string>>

/** A message as the page renders it: an id, a role, and parts (text, tool calls, ...). */
export type ChatMessageView = {
  id: string
  role: 'user' | 'assistant' | 'system'
  parts: Record<string, unknown>[]
}

export type ChatDetail = { chat: ChatSummary; messages: ChatMessageView[] }

/** One block of instructions an agent is given, as it is written in the code. */
export type AgentPrompt = {
  id: string
  title: string
  /** When the agent is given this one. */
  when: string
  text: string
  /** True when the text has ‹marks› where a task's own data goes. */
  template: boolean
}

export type AgentTool = {
  name: string
  /** What the model is told the tool is for. */
  description: string
  /**
   * What calling it does: only reads; changes something, and so waits for the owner's approval; or acts,
   * but only inside the sandbox, which is closed off from everything else.
   */
  effect: 'reads' | 'asks' | 'sandbox'
}

export type AgentEntry = {
  id: string
  group: 'factory' | 'panel'
  name: string
  /** One sentence on what it does. */
  role: string
  runsIn: 'sandbox' | 'server'
  /** The model or the coding agent behind it, as configured now, and how it is changed. */
  engine: { value: string; change: string }
  when: string
  tools: AgentTool[]
  prompts: AgentPrompt[]
  /** Ids of shared context that is added to every message it gets. */
  shared: string[]
  /** The files its instructions and tools are written in. */
  source: string[]
  /** Who the agent is, for the agents that have a persona. */
  persona?: Persona
}

export type AgentsView = {
  agents: AgentEntry[]
  /** Text added to what every panel agent is given, kept in one file for all of them. */
  shared: AgentPrompt[]
  /** Which coding agent builds, plans and reviews, and what can be changed about it. */
  settings: AgentSettings
}

/** The model each agent last reported on a pass of a task, by role and then by agent; none where it never named one. */
export type RoleModels = Partial<Record<AgentRole, Record<string, string>>>

/** What the catalog writes where no model is chosen, and where the security effort is fixed; the page puts the localized text in their place. */
export const DEFAULT_MODEL_WORD = 'modelo padrão'
export const FIXED_EFFORT_WORD = 'esforço fixo'

/** The roles of a coding agent (the security role's effort is pinned at the highest, never chosen) that the owner can give to one agent or another. */
export type AgentRole = 'builder' | 'planner' | 'reviewer' | 'merger' | 'security' | 'lens'

/** The effort levels from lowest to highest that any engine lists, so the highest of a list can be told. */
const EFFORT_RANK = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The most effort the security role is pinned to. The review of #457 reported the review at the engine's maximum
 * timing out and costing several times the build, and asked for the highest level that keeps the cases inside
 * their limit. `high` is that level by judgment, not yet by measurement: `pnpm evals:check` with real models
 * decides it, and this constant is the only place to change if it does not hold.
 */
export const SECURITY_EFFORT_CEILING = 'high'

/**
 * The effort the security role always runs at: the highest its engine offers for the model, up to
 * `SECURITY_EFFORT_CEILING` (#241, #457). `undefined` when the engine lists no level it knows: the security
 * review then does not run, it never falls to a default.
 */
export function securityEffort(efforts: string[]): string | undefined {
  const ceiling = EFFORT_RANK.indexOf(SECURITY_EFFORT_CEILING)
  const known = efforts.filter((e) => {
    const rank = EFFORT_RANK.indexOf(e)
    return rank >= 0 && rank <= ceiling
  })
  return known.sort((a, b) => EFFORT_RANK.indexOf(b) - EFFORT_RANK.indexOf(a))[0]
}

export type EngineOption = {
  id: string
  /** False when the agent cannot start now, with what is missing. */
  ready: boolean
  problem?: string
}

export type AgentSettings = {
  /** Every coding agent the factory can run, and whether it could start now. */
  options: EngineOption[]
  /** What the owner chose; null where nothing was, so the environment or the default decides. */
  chosen: Record<AgentRole, string | null>
  /** What each role really uses now. */
  effective: Record<AgentRole, string>
  /** The model the harness is told to use after inheritance and security fallback. */
  effectiveModel: Record<AgentRole, string | null>
  /** Only the overrides saved for the current engine. */
  chosenModel: Record<AgentRole, string | null>
  chosenEffort: Record<AgentRole, string | null>
  /** The models and effort levels each agent can be given. */
  engines: Record<string, EngineModels>
  /** Repositories that name an agent of their own, which wins over what is chosen here. */
  repositoriesWithOwn: { repository: string; builder: string | null; reviewer: string | null }[]
}

/** One change of the agent settings: what a role had, what it has now, and when. A null is the default. */
export type AgentSettingChange = {
  id: number
  role: AgentRole
  field: 'engine' | 'model' | 'effort'
  oldValue: string | null
  newValue: string | null
  actor: string
  at: string
}

/** A model a coding agent can be told to use, and the effort levels it takes. */
export type ModelOption = {
  id: string
  label: string
  note: string
  efforts: string[]
}

export type EngineModels = {
  /** Named factory fallback for security, subject to availability in models. */
  securityDefault?: string
  models: ModelOption[]
  /** The effort levels the agent takes when no model is chosen. */
  efforts: string[]
}

/** Where the change of Claude Code account is, as the panel shows it. The token itself is never part of it. */
export type ClaudeLoginState =
  | { status: 'idle' }
  | { status: 'waiting'; url: string; expiresAt: string }
  | { status: 'checking' }
  | { status: 'done' }
  | { status: 'error'; message: string }

/** Where the change of the factory's Codex account is, as the panel shows it. No token is ever part of it. */
export type CodexLoginState =
  | { status: 'idle' }
  | { status: 'waiting'; userCode: string; verificationUri: string }
  | { status: 'checking' }
  | { status: 'done' }
  | { status: 'error'; message: string }

/** The factory's Codex account: who it is, and where a change of account is. */
export type CodexConnection = {
  account:
    { connected: false; problem?: string } | { connected: true; email?: string; plan?: string }
  login: CodexLoginState
}

/**
 * The least and the most minutes an owner may give a run in a repository. The form and the server both
 * validate against them; `factory/run-limit.ts` says where the least comes from.
 */
export const MIN_RUN_MINUTES = 50
export const MAX_RUN_MINUTES = 240

/**
 * A repository whose line is stopped (`server/line/`): nothing of it runs or integrates but one fix, shown at
 * the top of the board.
 */
export type StoppedLine = {
  repository: string
  cause: 'promotion_red' | 'mass_failure'
  /** What is blocked: `workspace -> develop`, or the failure signature. */
  surface: string
  issueNumber: number
  issueUrl: string
  /** `escalated` once the fixes ran out and a person has it. */
  status: 'open' | 'escalated'
  attempts: number
  /** ISO time the line stopped. */
  since: string
  /**
   * What the stopped line holds back (`FACTORY_LINE_STOP_SCOPE`): the rest of the repository (`hold`), or nothing,
   * with only its fix going first (`fix_first`).
   */
  scope: 'hold' | 'fix_first'
}

/** What the page of one repository shows (`/repositories/<owner>/<name>`). A cost or a value that is unknown is null, never zero. */
export type RepositoryDetail = {
  repository: string
  /** The repository's tasks, one entry per stage that has any. */
  tasks: { stage: string; count: number }[]
  /** The last 30 agent passes of its tasks, newest first. */
  passes: {
    id: number
    taskId: number
    issueNumber: number
    role: string
    harness: string
    model: string | null
    durationMs: number
    costUsd: number | null
    ok: boolean
    at: string
  }[]
  /** Open findings of the repository or of one of its tasks, newest first. */
  findings: {
    id: number
    kind: string
    subject: string
    taskId: number | null
    detail: string
    firstSeenAt: string
  }[]
  patterns: {
    id: number
    className: string
    invariant: string
    taskIds: number[]
    lastSeenAt: string
  }[]
  /** Each indicator with points for the repository: 14 days, oldest first, a day with no point has a null value. */
  indicators: {
    metric: string
    label: string
    unit: string
    days: { day: string; value: number | null; samples: number | null }[]
  }[]
  /** The last 14 days of passes by role; `costUsd` leaves out the passes whose cost is unknown. */
  costByRole: { role: string; passes: number; costUsd: number; unknownShare: number }[]
  /** The last 14 days of reviews by reviewer harness. */
  reviewRounds: {
    reviewer: string
    tasks: number
    plateauShare: number
    changesPerTask: number
  }[]
  /** The repository's active overlay (#1731), or null when it has none. */
  overlay: Overlay | null
  /** Every adjustment of the overlay, newest first, with its measure once one was read. */
  adjustments: {
    id: number
    proposedBy: AdjustmentProposer
    change: OverlayChange
    reason: string
    mode: AdjustmentMode
    state: AdjustmentState
    /** Why it was refused, when it was. */
    refusal: string | null
    measure: AdjustmentMeasure | null
    /** Why it was kept or undone, or why the last measure did not decide. */
    measureReason: string | null
    appliedAt: string | null
    measuredAt: string | null
    createdAt: string
  }[]
}

/** The roles a pass of the history can be filtered by. */
export const HISTORY_ROLES = [
  'builder',
  'planner',
  'reviewer',
  'merger',
  'security',
  'lens',
] as const

/** One pass an agent made, found by the text of what it did, and the task it belongs to. */
export type HistoryResult = {
  taskId: number
  issueNumber: number
  displayIdentifier: string | null
  title: string
  repository: string
  /** The pass the trace is of; null when the factory holds no pass for that trace. */
  runId: number | null
  role: string | null
  attempt: number | null
  at: string | null
  costUsd: number | null
  inputPreview: string
  outputPreview: string
  /** The trace in Looptrace, when `FACTORY_TRACE_UI_URL` is set. */
  traceUrl: string | null
}

/** What `GET /api/panel/history` answers. With no endpoint set it is `{ enabled: false }`. */
export type HistoryReport =
  | { enabled: false; variable: string }
  | { enabled: true; results: HistoryResult[]; page: number; hasMore: boolean }

/** The 502 body: Looptrace did not answer, or answered something the panel cannot read. */
export type HistoryError = { error: 'trace_unavailable'; message: string }

/** One piece of evidence of a journey or a finding: what an agent did and saw, and its screenshot. */
export type ReleaseCheckEvidenceView = {
  /** `step` for the agent that went through it, `second_pass` for the one that repeated it. */
  kind: 'step' | 'second_pass'
  /** The pass that kept it; null for evidence stored before passes were named. */
  by: string | null
  did: string | null
  saw: string
  url: string | null
  /** The screenshot, served at `/api/panel/release-check/shots/<id>`; null when none was kept. */
  shotId: number | null
}

/** One journey of a release check round, as the board shows it. */
export type ReleaseCheckJourneyView = {
  journey: string
  /** What the journey is called; its key when the list of journeys no longer has it. */
  title: string
  state: 'planned' | 'running' | 'passed' | 'failed' | 'unknown'
  oracle: string
  observed: string | null
  /** What the user does, in order; empty when the list of journeys no longer has it. */
  steps: string[]
  evidence: ReleaseCheckEvidenceView[]
}

/** One finding of a release check round, as the board shows it. */
export type ReleaseCheckFindingView = {
  id: number
  source: string
  title: string
  severity: 'blocker' | 'high' | 'medium' | 'low'
  state:
    | 'found'
    | 'not_reproduced'
    | 'reproduced'
    | 'filed'
    | 'duplicate'
    | 'held'
    | 'verified'
    | 'reopened'
  /** The steps a person repeats, as the agent wrote them. */
  steps: string
  expected: string
  actual: string
  issueNumber: number | null
  evidence: ReleaseCheckEvidenceView[]
  /** The policy and reason the trust layer's guard refused its issue under, when it is held for that (#2019). */
  refusal: { policy: string; reason: string } | null
}

/** One release check round with what it went through and what it found. */
export type ReleaseCheckRoundView = {
  id: number
  tag: string
  sha: string
  mode: 'trial' | 'auto'
  state: 'running' | 'passed' | 'found' | 'incomplete' | 'blocked'
  skippedTags: string[]
  startedAt: string
  endedAt: string | null
  /** Why the round stopped early, or null. */
  reason: string | null
  journeys: ReleaseCheckJourneyView[]
  findings: ReleaseCheckFindingView[]
}

/** The release check board: the repository it tests, how it is set, and its rounds, newest first. */
export type ReleaseCheckBoard = {
  repository: string
  mode: 'off' | 'trial' | 'auto'
  /** Whether a staging panel is configured: without one no round starts. */
  staging: boolean
  rounds: ReleaseCheckRoundView[]
}

/** How often a scorer answered one of its labels. */
export type ScorerLabelCount = { label: string; score: number; judged: boolean; count: number }

/** One day of a scorer and role: how many verdicts the judge could tell, and how many of those passed. */
export type ScorerDay = { day: string; judged: number; passed: number }

/** How one scorer judged one agent role in the last 30 days. */
export type ScorerRateView = {
  scorer: string
  title: string
  role: string
  /** Verdicts whose judge could tell, how many of those passed and failed. */
  judged: number
  passed: number
  failed: number
  /** Verdicts whose judge could not tell, or whose answer did not read: they count in no rate. */
  unclear: number
  /** Failed verdicts no proposal covers yet. */
  waiting: number
  /** What the judges of this scorer and role cost. */
  costUsd: number
  /** Every label of the scorer, in its own order, with how often it was answered. */
  labels: ScorerLabelCount[]
  /** The last 14 days, oldest first, a day with no verdict included. */
  days: ScorerDay[]
}

/** One verdict: what a judge answered about one pass of an agent. */
export type ScorerVerdictView = {
  id: number
  scorer: string
  title: string
  role: string
  /** `passed`, `failed`, `unclear` (the judge could not tell) or `error` (its answer did not read). */
  result: 'passed' | 'failed' | 'unclear' | 'error'
  label: string
  score: number | null
  reason: string
  cause: string | null
  taskId: number
  repository: string
  issueNumber: number
  createdAt: string
  /** The pass that was judged: its agent, how long it ran and what it cost. */
  harness: string
  model: string | null
  durationMs: number
  passCostUsd: number | null
  /** What the judge cost. */
  costUsd: number | null
  /** The issue of the proposal that covers it. */
  proposalIssue: number | null
}

export type ImprovementProposalView = {
  id: number
  scorer: string
  title: string
  role: string
  mode: 'trial' | 'auto'
  outcome: 'proposed' | 'skipped' | 'error'
  reason: string
  issueNumber: number | null
  verdicts: number
  passRate: number | null
  createdAt: string
}

/** A scorer as the page explains it: who it judges and what each label is worth. */
export type ScorerRuleView = {
  scorer: string
  title: string
  roles: string[]
  needsIssue: boolean
  /** Its label is computed from the task's history, with no model (#1947): no judge model, no calibration. */
  computed: boolean
  labels: { label: string; score: number; judged: boolean; passes: boolean }[]
  /** How the owner set it: whether it judges, the share of finished passes it samples and its judge's model. */
  enabled: boolean
  sample: number
  model: string
  /** Whether the owner chose the model, or it is the default. */
  modelChosen: boolean
  /** The model it runs on when the owner chose none: the Decisions API for some scorers (#1706). */
  defaultModel: string
}

/** A request to judge the passes of a period with one scorer. */
export type ScorerBackfillView = {
  id: number
  scorer: string
  title: string
  from: string
  to: string
  sample: number
  createdAt: string
  /** When no pass of the period was left for it to judge; null while it runs. */
  doneAt: string | null
}

/** What judging the passes of a period would do, shown before the owner confirms. */
export type ScorerBackfillPreview = {
  /** Pairs of the period that already have a verdict, the ones this request adds and the ones left unjudged. */
  already: number
  adds: number
  remaining: number
  /** What the added verdicts would cost, from the average of this scorer's verdicts; null with none to go by. */
  estimatedUsd: number | null
}

/** The passes of the judging window, from finished to judged. */
export type ScoringFunnel = {
  /** Finished passes a scorer may judge. */
  passes: number
  /** Pairs of pass and scorer, and how many of them the sample takes. */
  pairs: number
  sampled: number
  /** Sampled pairs with a verdict, and the ones still to judge. */
  judged: number
  pending: number
}

/**
 * Where a judge's calibration against a person's labels stands (#1235): never run, run for another model or other
 * instructions, run without a usable answer for every entry or a pass a person failed, above the owner's
 * false-pass threshold, or calibrated. Only a calibrated judge's failures file an issue.
 */
export type CalibrationStatus =
  'never' | 'stale' | 'insufficient' | 'above_threshold' | 'calibrated'

/** The last completed calibration run of a scorer: how far its judge agreed with a person. */
export type CalibrationRunView = {
  id: number
  doneAt: string
  judgeModel: string
  entries: number
  answered: number
  invalid: number
  /** Answers that said the judge could not tell, and the ones with a judged label: all of them for a calibration. */
  abstained: number
  usable: number
  exact: number
  passFail: number
  humanFailed: number
  falsePasses: number
  exactRate: number | null
  passFailRate: number | null
  /** The share of the passes a person failed that the judge passed; null when a person failed none. */
  falsePassRate: number | null
  /**
   * The share of failures in the set (#1826), null with no entry. A run draws failures apart from passes, so the set
   * is not the production mix: its exact and pass-fail rates are read beside it, and LoopTrace's calibration measures
   * the production mix.
   */
  prevalence: number | null
  /** The failing and passing outcome labels the run drew; null for a run queued before it counted them. */
  drawnFailing: number | null
  drawnPassing: number | null
}

export type ScorerCalibrationView = {
  scorer: string
  title: string
  status: CalibrationStatus
  /** Passes a person labelled for this scorer. */
  labelled: number
  /** A run waits for the judge. */
  running: boolean
  last: CalibrationRunView | null
  /** Its judge's calibration in LoopTrace against the outcome of each pass (#1670); null when never asked. */
  looptrace: LoopTraceCalibrationView | null
  /**
   * The calibration of the native evaluator LoopTrace runs by itself with the same question (#1744), shown beside
   * the exported one; it files nothing. Null when the judge has none or it was never asked.
   */
  looptraceNative: LoopTraceCalibrationView | null
  /**
   * Where the scorer is judged (#1746): `looptrace` when its native evaluator passes and LoopTrace judges it instead
   * of the factory, `factory` otherwise.
   */
  judgedBy: 'looptrace' | 'factory'
  /**
   * For a scorer LoopTrace judges, the UTC days in a row, ending today, on which LoopTrace answered for it, at most
   * `aloneDays`: under that the factory's own calibration must pass too. 0 for a scorer the factory judges.
   */
  loopTraceDays: number
}

/**
 * Where a judge stands in LoopTrace (#1670): no answer, an answer the factory does not trust, a calibration of
 * another judge, too few pairs, too many abstentions, too many false passes, too little agreement, or calibrated.
 */
export const LOOPTRACE_STATUSES = [
  'unreached',
  'refused',
  'other_judge',
  'insufficient',
  'abstains',
  'above_threshold',
  'low_agreement',
  'calibrated',
] as const
export type LoopTraceStatus = (typeof LOOPTRACE_STATUSES)[number]

export type LoopTraceCalibrationView = {
  status: LoopTraceStatus
  /** When the request that decides was made. */
  at: string
  from: string
  to: string
  /** Pairs where the judge and the outcome both said pass or fail, and the verdicts that abstained. */
  n: number | null
  abstained: number | null
  agreement: number | null
  kappa: number | null
  kappaStandardError: number | null
  falsePassRate: number | null
  abstentionRate: number | null
  reason: string
  /** The newest request LoopTrace did not answer, after the answer that still decides. */
  unreached: { at: string; reason: string } | null
}

/** One period of a judge's score series in LoopTrace (#1893). */
export type LoopTraceScorePoint = {
  periodStart: string
  /** The verdicts LoopTrace counted in the period. */
  samples: number
  /** Their mean score, null when LoopTrace gave none. */
  avgScore: number | null
  /** How many verdicts had each label. */
  labels: Record<string, number>
}

/**
 * The score series LoopTrace holds for a scorer's current judge over the last 7 days (#1893), shown beside the
 * factory's own rates: `answered` with its points, `unknown` when LoopTrace was not reached (with why), or `off` when
 * the factory sends nothing to LoopTrace.
 */
export type LoopTraceScoresView = {
  scorer: string
  /** The evaluator that holds the current judge's verdicts. */
  evaluator: string
  state: 'answered' | 'unknown' | 'off'
  /** Why the series is unknown; null otherwise. */
  reason: string | null
  /** Oldest first. */
  points: LoopTraceScorePoint[]
}

/**
 * Why a pass is worth a person's label (#1235): its work was sent back, it ended with an error, its task took many
 * review rounds, or it ran out of time. The server emits only these, and the panel names each in every language.
 */
export const CALIBRATION_SIGNALS = ['sent_back', 'error', 'review_rounds', 'out_of_time'] as const
export type CalibrationSignal = (typeof CALIBRATION_SIGNALS)[number]

/** A pass a person may label, the ones that went badly first. */
export type CalibrationCandidate = {
  runId: number
  taskId: number
  repository: string
  issueNumber: number
  role: string
  attempt: number
  ok: boolean
  at: string
  /** Why it is worth a label, in the order of `CALIBRATION_SIGNALS`. */
  signals: CalibrationSignal[]
  labels: { scorer: string; label: string; by: string; at: string }[]
}

/** What `GET /api/panel/self-improvement/calibration` answers. */
export type CalibrationCandidates = { candidates: CalibrationCandidate[] }

/** What a judge reads of one pass, as the owner inspects it before labelling. */
export type CalibrationEvidence = { message: string }

/** The self-improvement page: how it is set, the pass rates, the verdicts and what was proposed. */
/** A scorer the owner wrote on the page whose draft pull request is open, waiting for the owner's review (#1102). */
export type PendingScorer = { key: string; name: string; number: number; url: string }

/** What `GET /api/panel/self-improvement/scorers` answers. */
export type PendingScorers = { scorers: PendingScorer[] }

/** What submitting a scorer answers: its draft, the one already open for its key when `existing`. */
export type ScorerDraftOpened = { key: string; number: number; url: string; existing: boolean }

export type SelfImprovementBoard = {
  mode: 'off' | 'trial' | 'auto'
  /** The model a text judge runs on when the owner chose none; a scorer's own default is on its rule. */
  defaultModel: string
  /** The repository a proposal is filed on. */
  repository: string
  /** The limits the cycle runs by. */
  limits: {
    /** Failures of one scorer and role that lead to a proposal at once, and the fewer that do after `ageDays`. */
    due: number
    min: number
    ageDays: number
    /** A pass is judged once it is this old, and never after `windowDays`. */
    settleMinutes: number
    windowDays: number
    passingScore: number
    perPass: number
    /** Verdicts the cron records in an hour at most. */
    perHour: number
  }
  funnel: ScoringFunnel
  /** When the newest verdict was recorded. */
  lastVerdictAt: string | null
  rules: ScorerRuleView[]
  rates: ScorerRateView[]
  /** The newest verdicts, failed or not. */
  verdicts: ScorerVerdictView[]
  proposals: ImprovementProposalView[]
  /** What the owner asked to judge again, newest first. */
  backfills: ScorerBackfillView[]
  /** Each scorer's 7-day score series in LoopTrace (#1893), in the scorers' order. */
  looptraceScores: LoopTraceScoresView[]
  /** Each scorer's calibration against a person's labels (#1235), and the threshold it is held to. */
  calibration: {
    falsePassMax: number
    /**
     * The limits a judge's calibration in LoopTrace is held to besides `falsePassMax` (#1670), and the days in a row
     * LoopTrace must answer for a scorer it judges before the factory's own calibration stops counting (#1746).
     */
    looptrace: { kappaMin: number; abstentionMax: number; minPairs: number; aloneDays: number }
    scorers: ScorerCalibrationView[]
  }
}

/** Where the value of a setting of an automation comes from (#1099). */
export type AutomationModeSource = 'environment' | 'default' | 'saved'

/** One setting of an automation, as it is in force: the variable that sets it, its value and where that came from. */
export type AutomationModeView = {
  variable: string
  /** The value in force; `invalid` when the variable holds a word the factory refuses. */
  value: string
  /** What the variable holds when its value is `invalid`. */
  raw?: string
  source: AutomationModeSource
  /** How many repositories choose a value of their own over this one (the release mode). */
  overrides?: number
}

/** The newest decision an automation recorded, from its own decision table. */
export type AutomationDecisionView = { table: string; at: string; summary: string; reason?: string }

/** One automation of the factory: a cron, or a step of every run, with its settings and its last decision. */
export type AutomationView = {
  id: string
  kind: 'cron' | 'step'
  /** The cron expression, for a cron. */
  schedule?: string
  modes: AutomationModeView[]
  /** Undefined when the automation records no decisions; null when it records them and has none yet. */
  lastDecision?: AutomationDecisionView | null
}

export type AutomationsView = { automations: AutomationView[] }

/** The roles a person on the owner's list may hold (#1192). A `viewer` (#1238) follows every request and changes nothing. `owner` is never one: it comes from the environment. */
export const PERSON_ROLE_NAMES = ['requester', 'pm', 'viewer'] as const
export type PersonRole = (typeof PERSON_ROLE_NAMES)[number]
/** Who a panel session is: the owner, or a person on the list with their role. */
export type PanelRole = 'owner' | PersonRole

/** One person the owner let into the panel: a GitHub account by numeric id, or a Google address. */
export type PersonView = {
  id: number
  provider: 'github' | 'google'
  /** The numeric GitHub id, or the lower-case Google address. */
  account: string
  /** The GitHub login it was added as, or the address. */
  label: string
  role: PersonRole
  updatedAt: string
}
export type PeopleView = { people: PersonView[] }

/**
 * The scopes a machine key may hold (#1756): a closed list. `release_check` is what a round needs from the staging
 * panel, `self_deploy_gate` the reads the self-deploy gate makes there, `operator` the panel API the owner's own
 * automation calls. No scope manages keys or signs anyone in.
 */
export const MACHINE_KEY_SCOPES = ['release_check', 'self_deploy_gate', 'operator'] as const
export type MachineKeyScope = (typeof MACHINE_KEY_SCOPES)[number]
/** The longest a machine key may live, in days. */
export const MACHINE_KEY_MAX_DAYS = 90

/** A machine key as the panel lists it: never its value, never its hash. */
export type MachineKeyView = {
  id: number
  name: string
  scope: MachineKeyScope
  createdAt: string
  expiresAt: string
  revokedAt: string | null
  lastUsedAt: string | null
  state: 'active' | 'expired' | 'revoked'
}
export type MachineKeysView = { keys: MachineKeyView[] }
/** The answer to a creation, the only one that ever holds the key's value. */
export type MachineKeyCreated = { key: string; machineKey: MachineKeyView }

/** A policy violation the trust layer recorded in one of the factory's conversations (#1959), never its text. */
export type TrustViolationView = {
  id: string
  /** The validator or policy it broke. */
  policy: string
  severity: string | null
  /** Whether the inline guard blocked it; null when the trust layer did not say. */
  blocked: boolean | null
  at: string | null
  /** The conversation it was found in, as the factory sent it (`loopfactory:<source>:<id>`). */
  conversationId: string | null
  /** The task the conversation names, when it names one. */
  task: { id: number; repository: string; issueNumber: number } | null
}

export type TrustThemeView = { name: string; count: number }

export type TrustTrendView = {
  period: string
  conversations: number | null
  violations: number | null
  sentiment: number | null
  intents: Record<string, number>
}

/**
 * What the trust layer found in the factory's conversations (#1959): `answered` with its violations, themes and
 * trends, `unknown` when it was not reached (with why), or `off` when the factory sends it nothing.
 */
export type TrustView = {
  state: 'answered' | 'unknown' | 'off'
  /** Why the findings are unknown; null otherwise. */
  reason: string | null
  violations: TrustViolationView[]
  themes: TrustThemeView[]
  trends: TrustTrendView[]
}
