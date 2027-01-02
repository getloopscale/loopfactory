import { sql } from 'drizzle-orm'
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core'

import { CODE_EVENT_KINDS, CODE_MODES, CODE_STATES, type CodeDiff } from '../../shared/code'
import {
  MACHINE_KEY_SCOPES,
  type DoctorReport,
  type ProvenCheck,
  type ProviderProofs,
  type StoredProof,
} from '../../shared/panel'
import { FINDING_STATES, JOURNEY_STATES, ROUND_STATES, SEVERITIES } from '../release-check/decide'
import { ATTEMPT_OUTCOMES } from '../self-deploy/decide'
import { OUTCOME_LABELS } from '../trace/outcome'

/** Raw bytes: a file a check wrote. */
const bytea = customType<{ data: Buffer }>({
  dataType: () => 'bytea',
})

/**
 * The stages of a task, in the order a successful run passes through them, then the ways a run ends
 * without delivering. `cancelled` is a run that was stopped because its issue no longer asks for it.
 */
export const TASK_STAGES = [
  'intake',
  'sandbox',
  'plan',
  'build',
  'push',
  'verify',
  'review',
  'waiting',
  'merge',
  'pr',
  'done',
  'released',
  'handoff',
  'failed',
  'cancelled',
] as const
export type TaskStage = (typeof TASK_STAGES)[number]

/**
 * One row per webhook delivery GitHub sends, kept whether or not it became work. The delivery ID
 * is unique, so a redelivery cannot be processed twice.
 */
export const ingress = pgTable('ingress', {
  id: serial('id').primaryKey(),
  deliveryId: text('delivery_id').notNull().unique(),
  event: text('event').notNull(),
  repository: text('repository'),
  payload: jsonb('payload').notNull(),
  /** `routed` is a delivery that was understood and starts no task: its code names what it means. */
  outcome: text('outcome', {
    enum: ['task_created', 'task_exists', 'ignored', 'routed'],
  }).notNull(),
  /** Stable code for the decision, so a refusal can be counted and searched. */
  code: text('code').notNull(),
  reason: text('reason').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
})

/** A unit of work for the factory. One per issue, whichever delivery asked for it first. */
export const task = pgTable(
  'task',
  {
    id: serial('id').primaryKey(),
    ingressId: integer('ingress_id')
      .notNull()
      .references(() => ingress.id),
    repository: text('repository').notNull(),
    /**
     * The task's number in its repository. A GitHub task holds the issue's own number. A Linear task holds
     * a negative local ordinal (`linear_task_ordinal`), never a number GitHub could assign.
     */
    issueNumber: integer('issue_number').notNull(),
    /** Where the work came from, and the tracker's own key for the item (the issue number, the Linear id). */
    source: text('source', { enum: ['github', 'linear'] })
      .notNull()
      .default('github'),
    externalId: text('external_id'),
    /** What a person reads for the item (`owner/repo#4`, `ENG-12`), and where it lives. */
    displayIdentifier: text('display_identifier'),
    itemUrl: text('item_url'),
    issueTitle: text('issue_title').notNull(),
    /**
     * The hash of the issue's title and body when it was labelled (`issueTextHash`): a run that finds them
     * changed on an issue whose author cannot write stops for the owner (#843). Null before it, and for Linear.
     */
    issueTextHash: text('issue_text_hash'),
    stage: text('stage', { enum: TASK_STAGES }).notNull().default('intake'),
    /** The commit the factory pushed. Evidence counts only when it names this SHA. */
    headSha: text('head_sha'),
    pullRequestUrl: text('pull_request_url'),
    /** The commit on the integration branch once the factory merged the pull request. */
    mergedSha: text('merged_sha'),
    /**
     * The commit of the integration branch where the issue was found already resolved: the agent changed
     * nothing, the checks passed there and the reviewer confirmed it. Such a task has no pull request.
     */
    resolvedSha: text('resolved_sha'),
    /**
     * The verified commit whose pull request waits for the integration branch's required checks: GitHub
     * merges it through auto-merge, and the `integrate-after-ci` cron finishes the integration. Null once
     * it is merged, sent back or handed to a person.
     */
    awaitingCiSha: text('awaiting_ci_sha'),
    /**
     * The verified pull request was not merged into the integration branch because a promotion into the
     * pre-release branch held new integrations out (`promotion_wait.hold_until`). It waits with
     * `awaiting_ci_sha` set, and the `integrate-after-ci` cron integrates it once the hold ends.
     */
    integrationHeld: boolean('integration_held').notNull().default(false),
    /** The run that holds the task's sandbox, written before it starts one: the sandbox's metadata names it. */
    sandboxRun: text('sandbox_run'),
    /**
     * The `run-task` job whose delivery took the task's run last (`factory/job-holder.ts`): the same job delivered
     * again fails only a run that is still its own. Null when no delivery recorded itself.
     */
    runJobId: text('run_job_id'),
    /** When that delivery ended on its own: what it left, queued again or finished, is no longer its to fail. */
    runJobEndedAt: timestamp('run_job_ended_at', { withTimezone: true }),
    /** What the run has spent so far, agents included. It grows while the run is going. */
    costUsd: real('cost_usd').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('task_issue_unique').on(table.repository, table.issueNumber),
    unique('task_source_item_unique').on(table.repository, table.source, table.externalId),
  ],
)

/** Every stage a task entered, in order. `task.stage` is only the latest of these. */
export const stageEvent = pgTable(
  'stage_event',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    stage: text('stage', { enum: TASK_STAGES }).notNull(),
    detail: jsonb('detail'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  // The board reads each task's history through subqueries keyed on the task, a stage and the order of its
  // events; without this index each one scans the whole table, and the panel's poll took 20 seconds. Some of
  // them look for the event just before or after another of any stage, which the second index answers.
  (table) => [
    index('stage_event_task_stage_id').on(table.taskId, table.stage, table.id),
    index('stage_event_task_id_id').on(table.taskId, table.id),
  ],
)

/**
 * What the factory itself observed about a commit: a check it ran, on that SHA, with its real exit
 * code. An agent's account of its own work is never stored here.
 */
export const evidence = pgTable(
  'evidence',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    name: text('name').notNull(),
    command: text('command').notNull(),
    sha: text('sha').notNull(),
    exitCode: integer('exit_code').notNull(),
    timedOut: boolean('timed_out').notNull(),
    passed: boolean('passed').notNull(),
    /** The tail of stdout and stderr. */
    output: text('output').notNull(),
    durationMs: integer('duration_ms').notNull(),
    /** Declared files of the check that were not stored, and why. */
    omitted: jsonb('omitted').$type<string[]>().notNull().default([]),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('evidence_task_id_id').on(t.taskId, t.id)],
)

/**
 * Whether the tests a head adds depend on the change (#550): one row per task and head, kept apart from `evidence`
 * so the gate never reads it as a check. `outcome` is `proven`, `unproven`, `no_tests` or `not_run`.
 */
export const testProof = pgTable(
  'test_proof',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade' }),
    sha: text('sha').notNull(),
    outcome: text('outcome').notNull(),
    /** The check that failed on the base (`proven`), or why the step could not run (`not_run`). */
    detail: text('detail'),
    /** The test files copied onto the base. */
    files: jsonb('files').$type<string[]>().notNull().default([]),
    mode: text('mode').notNull(),
    /** How the proof ran (#721): `named` (only the files, by the repository's runner), `checks`, or null for neither. */
    method: text('method'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('test_proof_task_sha').on(t.taskId, t.sha)],
)

/**
 * A file a check wrote at a declared path, copied out of the sandbox for the commit it ran on. It is data made
 * by code the agent wrote: the panel serves it only as an inert file, to the owner.
 */
export const evidenceArtifact = pgTable(
  'evidence_artifact',
  {
    id: serial('id').primaryKey(),
    evidenceId: integer('evidence_id')
      .notNull()
      .references(() => evidence.id, { onDelete: 'cascade' }),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    sha: text('sha').notNull(),
    path: text('path').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    content: bytea('content').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('evidence_artifact_task_id').on(table.taskId, table.id)],
)

/**
 * An agent's CLI session, as the tar.gz of the harness's session folder, so a task whose sandbox is gone can
 * resume it in a new one. One row per task and role, replaced by each run. Never holds a login.
 */
export const agentSession = pgTable(
  'agent_session',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    harness: text('harness').notNull(),
    sessionId: text('session_id').notNull(),
    archive: bytea('archive').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique('agent_session_task_role').on(table.taskId, table.role)],
)

/**
 * A terminal a person opened on a stopped agent's kept session: the agent's own CLI, interactive, in a sandbox.
 * A task has at most one open row (the unique index), which is what makes a terminal the task's one writer.
 * `seenAt` is its heartbeat: an open row nobody renewed belongs to a process that is gone. The cost is never
 * known (an interactive CLI reports none), so `costUsd` stays null and is not zero.
 */
export const terminalSession = pgTable(
  'terminal_session',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    engine: text('engine').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** Why it closed: `closed`, `idle`, `limit`, `abandoned` or `failed`. */
    closeReason: text('close_reason'),
    /** What went wrong, when the terminal did not start or its session was not kept. */
    error: text('error'),
    costUsd: real('cost_usd'),
  },
  (table) => [
    uniqueIndex('terminal_session_one_open')
      .on(table.taskId)
      .where(sql`${table.closedAt} is null`),
  ],
)

/**
 * What an independent reviewer decided about one commit. `invalid` is an answer the factory could
 * not read as a verdict, which counts as no approval.
 */
export const review = pgTable(
  'review',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    round: integer('round').notNull(),
    sha: text('sha').notNull(),
    reviewer: text('reviewer').notNull(),
    verdict: text('verdict', { enum: ['approve', 'changes', 'invalid'] }).notNull(),
    summary: text('summary').notNull(),
    findings: jsonb('findings').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('review_task_id_id').on(t.taskId, t.id)],
)

/**
 * The plan the builder wrote before it changed anything (`ChangePlan`): the files, the order, the risks,
 * the proof and what it left out. The reviewer measures the diff against the latest one of the task, and a
 * run that continues the task (an answer, a person's changes) keeps it instead of planning again.
 */
export const changePlan = pgTable('change_plan', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id')
    .notNull()
    .references(() => task.id),
  baseSha: text('base_sha').notNull(),
  harness: text('harness').notNull(),
  plan: jsonb('plan').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Who asked a question: an agent in a sandbox (`agent`), or the scheduler before any run started, because the
 * issue was not ready to build (`readiness`, `scheduler/`).
 */
export const QUESTION_ORIGINS = ['agent', 'readiness'] as const

/** The part of one reply included in the answer, attributed when the question was answered. */
export type AnswerReply = {
  text: string
  by: string
  verifiedOwner: boolean
  source: 'comment' | 'automated' | 'board'
  /** Ask for changes on this question, recorded with the owner's decision. */
  requestChanges?: true
  /**
   * The deleted test files the owner withdrew the guard's finding for, chosen on the board (#1642): never read from
   * text. Only a board reply of the verified owner carries them (`guardWaivers`).
   */
  waives?: string[]
  commentId?: string
  authorId?: number
  association?: string
}

/**
 * A question the factory could not go on without. An agent's question snapshotted the sandbox when it was
 * asked, so an answer resumes the same session, with the same checkout, in a new sandbox. Everything needed
 * to do that lives here, because by then the process that asked may be gone. A readiness question has no
 * sandbox: its sandbox columns are empty, and an answer queues the task's first run again.
 */
export const question = pgTable(
  'question',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    origin: text('origin', { enum: QUESTION_ORIGINS }).notNull().default('agent'),
    body: text('body').notNull(),
    /** The comment the factory posted on the issue. */
    commentId: text('comment_id').notNull(),
    askedAt: timestamp('asked_at', { withTimezone: true }).notNull().defaultNow(),
    snapshotId: text('snapshot_id'),
    sessionId: text('session_id'),
    harness: text('harness'),
    repoDir: text('repo_dir'),
    baseSha: text('base_sha'),
    /** The attempt the question interrupted, so the budget of three carries over. */
    attempt: integer('attempt'),
    /** What the run had spent when it stopped. */
    costUsd: real('cost_usd').notNull(),
    answer: text('answer'),
    answeredBy: text('answered_by'),
    answerReplies: jsonb('answer_replies').$type<AnswerReply[]>(),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    /** Set once, atomically, by the run that takes the answer, so two cannot resume one question. */
    resumedAt: timestamp('resumed_at', { withTimezone: true }),
  },
  (t) => [index('question_task_id_id').on(t.taskId, t.id)],
)

/**
 * What a person decided about a task from the panel. `approve` is pinned to the commit the person
 * looked at, so a later commit is not covered by it. `request_changes` carries what to change.
 */
export const decision = pgTable(
  'decision',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    kind: text('kind', {
      enum: [
        'approve',
        'request_changes',
        'withdrawn',
        'retry',
        'release',
        'would_release',
        'resolve',
      ],
    }).notNull(),
    /** The head commit when the person decided. */
    sha: text('sha'),
    note: text('note').notNull().default(''),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('decision_task_id_id').on(t.taskId, t.id)],
)

/**
 * What the factory delivered. A pre-release is the factory's own delivery and it makes one whenever
 * it has work worth handing over: a tag on the commit with the evidence behind it, marked as a
 * pre-release, that moves nothing on the default branch. A release is the promotion of that work
 * (the merge and the final tag), made by a person or by an agent's verdict.
 */
export const delivery = pgTable('delivery', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id')
    .notNull()
    .references(() => task.id),
  kind: text('kind', { enum: ['prerelease', 'release'] }).notNull(),
  tag: text('tag').notNull(),
  url: text('url').notNull(),
  /** The commit the tag points at. */
  sha: text('sha').notNull(),
  /** `factory`, `human` or `agent:<name>`. */
  actor: text('actor').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A release handed to a repository that publishes with changesets. The factory promoted `develop` to the
 * release branch and made no tag of its own; the repository's release workflow opens a Version Packages
 * pull request, the factory merges it once its checks are green, and the workflow publishes. The row
 * waits until the published releases appear, then names them and the tasks they shipped.
 */
export const publication = pgTable('publication', {
  id: serial('id').primaryKey(),
  /** The task whose release started it. */
  taskId: integer('task_id')
    .notNull()
    .unique()
    .references(() => task.id),
  repository: text('repository').notNull(),
  /** The branch the promotion landed on, which the Version Packages pull request targets. */
  releaseBranch: text('release_branch').notNull(),
  /** The merge commit of the promotion: what was released. */
  promotedSha: text('promoted_sha').notNull(),
  /** Who decided the release, which also covers merging the Version Packages pull request. */
  actor: text('actor').notNull(),
  /**
   * `failed` when the release workflow finished without a Version Packages pull request and the factory
   * could not release the promotion as its own; the reason is in `detail` and on the task.
   */
  status: text('status', { enum: ['waiting', 'published', 'failed'] })
    .notNull()
    .default('waiting'),
  /** The Version Packages pull request, once the factory merged it or saw it merged. */
  versionPullRequest: integer('version_pull_request'),
  /** The tags the repository's workflow published, once it did. */
  tags: jsonb('tags').$type<string[]>(),
  /** What the last look found: what it waits for, or why it cannot go on. */
  detail: text('detail'),
  /**
   * `changesets`: the repository's workflow versions and publishes. `tag`: the factory pushed `tag` and
   * the workflow that tag starts publishes it; the tasks are released once that workflow succeeded.
   * `own_tag`: always `failed`, the factory's own release merged and its tag could not be created, so the
   * next release that contains the task's merge carries it.
   */
  kind: text('kind', { enum: ['changesets', 'tag', 'own_tag'] })
    .notNull()
    .default('changesets'),
  /** The tag a `tag` publication waits for, and the page of its release. */
  tag: text('tag'),
  tagUrl: text('tag_url'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
})

/**
 * A release that waits for the release branch's required checks. The release pull request from `develop`
 * cannot merge before they report, so the factory turns auto-merge on, pinned to the head it saw, and the
 * `integrate-after-ci` cron finishes the release once GitHub merges it, or records why it did not.
 * A repository has at most one waiting release, since they would share the one release pull request.
 */
export const releaseWait = pgTable(
  'release_wait',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    repository: text('repository').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    pullRequestUrl: text('pull_request_url').notNull(),
    /** The head of the release pull request when the release was asked for: auto-merge is pinned to it. */
    sha: text('sha').notNull(),
    /** The branch the release lands on. */
    releaseBranch: text('release_branch').notNull(),
    bump: text('bump', { enum: ['patch', 'minor', 'major'] }).notNull(),
    /** Who decided the release: `human` or `agent:<name>` (`agent:coordinator` for the release train). */
    actor: text('actor').notNull(),
    /** The repository publishes with changesets, so the release becomes a publication once it lands. */
    changesets: boolean('changesets').notNull(),
    /** The checks the release branch required when the release was asked for. */
    checks: jsonb('checks').$type<string[]>().notNull(),
    status: text('status', { enum: ['waiting', 'merged', 'refused'] })
      .notNull()
      .default('waiting'),
    /** Why a refused release did not happen: the failed checks, a new push, a closed pull request. */
    detail: text('detail'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('release_wait_one_per_repository')
      .on(table.repository)
      .where(sql`${table.status} = 'waiting'`),
  ],
)

/**
 * The promotion of the integration branch into the pre-release branch when the pre-release branch takes
 * changes only through a pull request. The factory turns auto-merge on, pinned to the head it saw, on its
 * own pull request from the integration branch of the same repository, and GitHub merges it once the
 * required checks pass. Until `hold_until` new integrations are held out of the integration branch, so those
 * checks can finish; the hold expires on its own. A repository has at most one waiting promotion.
 */
export const promotionWait = pgTable(
  'promotion_wait',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    pullRequestUrl: text('pull_request_url').notNull(),
    /** The head of the promotion pull request the factory saw: auto-merge is pinned to it. */
    sha: text('sha').notNull(),
    /** Until when new integrations are held out of the integration branch. */
    holdUntil: timestamp('hold_until', { withTimezone: true }).notNull(),
    status: text('status', { enum: ['waiting', 'merged', 'closed'] })
      .notNull()
      .default('waiting'),
    /** What the last look found: why auto-merge could not be pinned, or how the wait ended. */
    detail: text('detail'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('promotion_wait_one_per_repository')
      .on(table.repository)
      .where(sql`${table.status} = 'waiting'`),
  ],
)

/**
 * A release under watch. After the factory (or a person through it) merges a pull request, the
 * checks on the merge commit are watched. If they turn red the factory opens a pull request that
 * reverts the merge, and goes no further: a person decides whether to merge it.
 */
export const watch = pgTable('watch', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id')
    .notNull()
    .references(() => task.id),
  repository: text('repository').notNull(),
  /** The merge commit on the default branch. */
  sha: text('sha').notNull(),
  /** The pull request that was merged, which is what a revert undoes. */
  pullRequestNumber: integer('pull_request_number').notNull(),
  /** The release tag, when there is one, for the notes. */
  tag: text('tag'),
  status: text('status', {
    // `reverting` is a red main whose revert is still being opened, so it is not shown as red yet.
    enum: ['watching', 'reverting', 'green', 'red', 'silent'],
  })
    .notNull()
    .default('watching'),
  /** The revert pull request, once the factory opened one. */
  revertUrl: text('revert_url'),
  /** The revert pull request's state as GitHub last reported it, read by `watch-main` (#1965). */
  revertState: text('revert_state', { enum: ['open', 'merged', 'closed'] }),
  /** Why the watch ended the way it did: the failing checks, a refused revert, a silent main. */
  detail: text('detail'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  /**
   * When a person said they dealt with a red main, or when a later release of the same branch passed its watch
   * (`endRecoveredWatches`, which says so in `detail`), so it leaves the inbox.
   */
  acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
})

/**
 * The factory's indicators watched after it integrated a change to its own agent configuration by itself
 * (#1657). One per merge commit: an indicator that leaves its band opens one revert, which a person merges or
 * closes.
 */
export const configurationWatch = pgTable(
  'configuration_watch',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    repository: text('repository').notNull(),
    issueNumber: integer('issue_number').notNull(),
    /** The merge commit on the integration branch. */
    sha: text('sha').notNull(),
    /** The pull request that was merged, which is what a revert undoes. */
    pullRequestNumber: integer('pull_request_number').notNull(),
    /** When the integration was recorded: the indicators before it are the baseline. */
    integratedAt: timestamp('integrated_at', { withTimezone: true }).notNull(),
    status: text('status', {
      // `reverting` is taken before the revert is opened, so two passes never open two.
      enum: ['watching', 'reverting', 'reverted', 'clear'],
    })
      .notNull()
      .default('watching'),
    /** The indicators that left their band, the first one heading the revert. */
    indicator: text('indicator'),
    /** The revert pull request, once the factory opened one. */
    revertUrl: text('revert_url'),
    /** What the watch ended with: the bands and deliveries, or why no revert was opened. */
    detail: text('detail'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [unique('configuration_watch_commit').on(t.repository, t.sha)],
)

/**
 * The LoopTrace monitor of a configuration watch (#1669), over the outcome verdicts of the factory's passes, whose
 * breach LoopTrace delivers to the factory's webhook. LoopTrace dedups a monitor on its evaluator, operator, threshold,
 * label and filter, which are the same for every watch, so the watches open at once share one monitor and its secret
 * (#2008): a later watch takes the id, secret, window and k of the live one instead of asking LoopTrace again. The
 * row is written before LoopTrace is asked, with the secret the factory generated, so a pass that fails leaves the
 * same secret for the next one; `monitorId` is set once LoopTrace created the monitor. The secret is kept sealed (`sealSecret` in `trace/monitor-webhook.ts`).
 */
export const configurationWatchMonitor = pgTable(
  'configuration_watch_monitor',
  {
    watchId: integer('watch_id')
      .primaryKey()
      .references(() => configurationWatch.id, { onDelete: 'cascade' }),
    /**
     * The monitor in LoopTrace: null before it is created, and again once the watch ended and the factory deleted it
     * (#1887), so an ended watch with one still has a monitor to delete.
     */
    monitorId: text('monitor_id'),
    sealedSecret: text('sealed_secret').notNull(),
    /** The window n, and k, the count of bad passes in it that breaches (`breachCount` in `metrics/binomial.ts`). */
    windowSize: integer('window_size').notNull(),
    breachCount: integer('breach_count').notNull(),
    /** k / n, as LoopTrace's `rateThreshold`. */
    rateThreshold: real('rate_threshold').notNull(),
    /** p0, the bad rate of the passes in the days before the integration, and how many outcomes it was read from. */
    baselineRate: real('baseline_rate').notNull(),
    baselineOutcomes: integer('baseline_outcomes').notNull(),
    /** Why LoopTrace has no monitor for the watch yet, from the last pass that asked. */
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('configuration_watch_monitor_monitor_id').on(t.monitorId)],
)

/**
 * Each signed delivery of a watch's monitor (#1669), once: `webhook-id` is the key, so a replay is refused. A
 * delivery for a monitor the factory does not know is not recorded, since nothing proved who sent it.
 */
export const monitorDelivery = pgTable('monitor_delivery', {
  webhookId: text('webhook_id').primaryKey(),
  monitorId: text('monitor_id').notNull(),
  watchId: integer('watch_id')
    .notNull()
    .references(() => configurationWatch.id, { onDelete: 'cascade' }),
  /** `received` until the delivery was decided. */
  outcome: text('outcome', {
    enum: [
      'received',
      'reverted',
      'watch_closed',
      'outside_window',
      'before_integration',
      'not_a_breach',
    ],
  }).notNull(),
  detail: text('detail'),
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * One execution of an agent: a build pass, a rework, a pass that continued after an answer, or a
 * review. It is what a task's cost is made of, so a cost can be said per execution, per agent and per
 * role. `costUsd` is empty when the agent reports no cost and none can be estimated.
 */
export const agentRun = pgTable(
  'agent_run',
  {
    id: serial('id').primaryKey(),
    /** The task the pass belongs to; null for the review of a pull request the factory did not open. */
    taskId: integer('task_id').references(() => task.id),
    /** The review of a pull request the pass was for, when it was not for a task. */
    externalReviewId: integer('external_review_id'),
    skills: jsonb('skills').$type<import('../../shared/skills').SkillOrigin[]>(),
    role: text('role', {
      enum: ['builder', 'planner', 'reviewer', 'merger', 'security', 'lens', 'code'],
    }).notNull(),
    /** The code session a `code` pass ran for, and the `code_event.seq` of the user message it answered. */
    codeSessionId: text('code_session_id'),
    codeMessageSeq: integer('code_message_seq'),
    harness: text('harness').notNull(),
    /** The model and effort the pass ran with, `default` when the owner chose none; null for a pass before this was recorded. */
    model: text('model'),
    effort: text('effort'),
    /** Tokens the agent reported; null for an agent that reports none. */
    tokensIn: integer('tokens_in'),
    tokensOut: integer('tokens_out'),
    /**
     * What each model the pass ran took of its cost and tokens, as the agent measured it (#2017); null when it did
     * not measure every model, or before this was recorded. Exported as one span per model (`trace/spans.ts`).
     */
    modelUsage: jsonb('model_usage').$type<import('../factory/harness').ModelUsage[]>(),
    attempt: integer('attempt').notNull(),
    costUsd: real('cost_usd'),
    costEstimated: boolean('cost_estimated').notNull().default(false),
    durationMs: integer('duration_ms').notNull(),
    ok: boolean('ok').notNull(),
    /** The agent stopped because its account's quota ran out. */
    quota: boolean('quota').notNull().default(false),
    sessionId: text('session_id'),
    /** The `agent_event.seq` range of the task the pass wrote (inclusive); null for a pass recorded before this. */
    eventFrom: integer('event_from'),
    eventTo: integer('event_to'),
    /** The pass answered a message of the owner (`agent_message`), it did not work on the task's issue. */
    conversation: boolean('conversation').notNull().default(false),
    /**
     * The configuration the pass ran under (`agentVersionOf` in `trace/spans.ts`): its repository's overlay revision
     * and, for the factory's own repository, the build's commit. Sent as `agent.version` (#1886); null before then.
     */
    agentVersion: text('agent_version'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('agent_run_task_id_id').on(t.taskId, t.id)],
)

/**
 * What the owner wrote to a task's agent from the panel, and what it answered. Messages of one task are
 * delivered one at a time, oldest first (`factory/conversation.ts`). `claimedAt` is the delivery's claim: a
 * claim older than the lease is taken again.
 */
export const agentMessage = pgTable(
  'agent_message',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['builder'] })
      .notNull()
      .default('builder'),
    author: text('author').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    text: text('text').notNull(),
    mode: text('mode', { enum: ['ask', 'guide'] }).notNull(),
    delivery: text('delivery', { enum: ['pending', 'delivered', 'failed'] })
      .notNull()
      .default('pending'),
    /** Why the delivery failed. */
    reason: text('reason'),
    answer: text('answer'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** The `conversation` job whose delivery holds the claim. Null for a working pass, or when none was recorded. */
    claimedByJob: text('claimed_by_job'),
    costUsd: real('cost_usd'),
  },
  (t) => [index('agent_message_task_delivery').on(t.taskId, t.delivery, t.id)],
)

/**
 * What an agent did while it worked, step by step: what it said, each tool it called and what came back.
 * One row per step, in the order it happened (`seq` within the task). The content is redacted and cut to
 * 8 KB before it is written (`factory/transcript.ts`), and rows older than 30 days are deleted.
 */
export const agentEvent = pgTable(
  'agent_event',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    role: text('role', { enum: ['builder', 'reviewer', 'merger'] }).notNull(),
    attempt: integer('attempt').notNull(),
    seq: integer('seq').notNull(),
    /** `enforcement`: a tool call the trust layer refused (#1957). A text column: a new kind needs no migration. */
    kind: text('kind', {
      enum: ['message', 'tool_use', 'tool_result', 'cost', 'error', 'enforcement'],
    }).notNull(),
    tool: text('tool'),
    content: text('content').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('agent_event_task_seq').on(t.taskId, t.seq)],
)

/** A code session: a conversation with an agent on one repository, in a work branch (`server/code/store.ts`). */
export const codeSession = pgTable('code_session', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  repository: text('repository').notNull(),
  baseBranch: text('base_branch').notNull(),
  workBranch: text('work_branch').notNull(),
  harness: text('harness').notNull(),
  model: text('model'),
  mode: text('mode', { enum: CODE_MODES }).notNull(),
  state: text('state', { enum: CODE_STATES }).notNull(),
  sandboxId: text('sandbox_id'),
  snapshotId: text('snapshot_id'),
  agentSessionId: text('agent_session_id'),
  /** The last diff read from the workspace when a turn ended, kept for a session whose sandbox is stopped. */
  lastDiff: jsonb('last_diff').$type<CodeDiff>(),
  lastDiffAt: timestamp('last_diff_at', { withTimezone: true }),
  /** The harness that produced `agentSessionId`: another harness cannot resume it. */
  agentSessionHarness: text('agent_session_harness'),
  /** The `code-turn` job whose delivery claimed the turn the session holds. Null when none was recorded. */
  turnJobId: text('turn_job_id'),
  /** When the owner asked the running turn to stop; the process that holds the pass ends it and clears this. */
  stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true }),
  /** The draft pull request opened from the work branch, once there is one. */
  pullRequestUrl: text('pull_request_url'),
  pullRequestNumber: integer('pull_request_number'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** What happened in a code session, numbered from 1 within it. The content is redacted and cut like a transcript's. */
export const codeEvent = pgTable(
  'code_event',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => codeSession.id),
    seq: integer('seq').notNull(),
    kind: text('kind', { enum: CODE_EVENT_KINDS }).notNull(),
    tool: text('tool'),
    content: text('content').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.seq] })],
)

/**
 * A process that creates sandboxes says it is alive here, every half minute. A sandbox names the process in
 * its metadata, so the supervisor can tell a sandbox whose owner died, on any host, from one in use. On its own
 * host the supervisor asks the system whether `pid` still runs since `started`; elsewhere it goes by the beat.
 */
export const sandboxLease = pgTable('sandbox_lease', {
  id: text('id').primaryKey(),
  host: text('host').notNull(),
  pid: integer('pid').notNull(),
  /** When the process started, in clock ticks since boot, so a later process with the same id is not taken for it. */
  started: text('started'),
  beatAt: timestamp('beat_at', { withTimezone: true }).notNull(),
  /**
   * When a supervisor pass first found the lease quiet. A beat clears it. A quiet lease is killed only once it
   * stays quiet for a lease window after this, so a process that comes back after an outage keeps its sandboxes.
   */
  staleSeenAt: timestamp('stale_seen_at', { withTimezone: true }),
})

/**
 * What the supervisor found wrong with the factory itself. `stalled` is work that stopped moving.
 * `orphaned` is something that waits for a thing that is gone: a job nobody queued, a resume that never
 * ran, a snapshot no question needs. A finding stays open while it is true and resolves when it is not.
 */
export const finding = pgTable('finding', {
  id: serial('id').primaryKey(),
  /** Identifies the problem, so the same one is not reported twice. */
  key: text('key').notNull().unique(),
  kind: text('kind', { enum: ['stalled', 'orphaned'] }).notNull(),
  subject: text('subject', {
    enum: [
      'run',
      'queued_run',
      'queue',
      'answer_resume',
      'snapshot',
      'revert',
      'back_merge',
      'handoff_merge',
      'review_send_back',
    ],
  }).notNull(),
  taskId: integer('task_id').references(() => task.id),
  /**
   * What the finding points at when it is not a task: a snapshot id, a question, a watch, the link of a
   * back-merge that conflicts with the integration branch, of a handed-over pull request a person did not merge, or
   * of the pull request whose review was not sent back because GitHub did not turn its auto-merge off.
   */
  ref: text('ref'),
  detail: text('detail').notNull(),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
})

/**
 * A webhook the factory asked GitHub to send again, so a delivery that keeps failing is tried a few
 * times and then left alone, instead of every five minutes for as long as GitHub keeps it.
 */
export const webhookRedelivery = pgTable('webhook_redelivery', {
  guid: text('guid').primaryKey(),
  attempts: integer('attempts').notNull().default(0),
  lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A repository the owner has let the factory work in. The GitHub App is installed on every
 * repository of the account, so being reachable is not permission: only a row with `enabled` makes a
 * labelled issue become a task. The columns after `enabled` are what the owner sets per project, and
 * an empty one means the factory's default.
 */
export const repository = pgTable('repository', {
  id: serial('id').primaryKey(),
  fullName: text('full_name').notNull().unique(),
  enabled: boolean('enabled').notNull().default(false),
  /** The Linear team whose labelled items become this repository's tasks; one repository per team. */
  linearTeamId: text('linear_team_id').unique(),
  /** The label a Linear item carries to ask for work; absent means `factory`. */
  linearLabel: text('linear_label'),
  /** The checks a commit must pass: `[{ name, command }]`. Empty means `npm test`. */
  checks: jsonb('checks').$type<{ name: string; command: string; artifacts?: string[] }[]>(),
  /**
   * The sandbox image: `browser` has a headless browser preinstalled, `go` a Go toolchain with `task` and
   * `golangci-lint`; `default` is the plain one.
   */
  sandboxImage: text('sandbox_image', { enum: ['default', 'browser', 'go'] })
    .notNull()
    .default('default'),
  /** Commands that rewrite files (a formatter) and decide nothing, run before each round of checks. */
  fixes: jsonb('fixes').$type<string[]>().notNull().default([]),
  /** `high: <glob>` / `medium: <glob>` lines that mark risky paths (#470); empty means the defaults. */
  riskPatterns: jsonb('risk_patterns').$type<string[]>().notNull().default([]),
  /** Domains the sandbox may reach besides GitHub, the agent and the npm registry. */
  egress: jsonb('egress').$type<string[]>().notNull().default([]),
  /** The domains of the project's `.factory/setup.json` the owner approved; only these reach the firewall. */
  approvedRecipeEgress: jsonb('approved_recipe_egress').$type<string[]>().notNull().default([]),
  /** The branch the work starts from and the pull request targets, when it is not the default branch. */
  baseBranch: text('base_branch'),
  /** The branch a release promotes into, when it is not the repository's default branch. */
  releaseBranch: text('release_branch'),
  /** False for a repository nobody watches: the agent decides what is unclear instead of asking. */
  askQuestions: boolean('ask_questions').notNull().default(true),
  /** The agent that builds and the one that reviews, when not the factory's default. */
  harness: text('harness'),
  reviewer: text('reviewer'),
  releaseMode: text('release_mode', { enum: ['manual', 'trial', 'auto'] }),
  /**
   * How approved work is delivered: `integrate` merges it, promotes and tags it; `pull_request` opens the pull request
   * and stops, for a repository whose owner keeps the merge (#1550).
   */
  delivery: text('delivery', { enum: ['integrate', 'pull_request'] })
    .notNull()
    .default('integrate'),
  /** Whether the reviewer reads pull requests the factory did not open, by authors with write access. */
  reviewExternalPulls: boolean('review_external_pulls').notNull().default(false),
  /** How long a run may last in this repository, in minutes; absent means the factory's default. */
  runLimitMinutes: integer('run_limit_minutes'),
  /** From this many minutes of lead time a task is at risk; absent means the factory's default. */
  leadTimeAtRiskMinutes: integer('lead_time_at_risk_minutes'),
  /** From this many minutes of lead time a task is overdue; absent means the factory's default. */
  leadTimeOverdueMinutes: integer('lead_time_overdue_minutes'),
  /**
   * The author of every commit the factory makes in this repository (#1551), the App staying committer;
   * absent means the App is author too.
   */
  commitAuthor: jsonb('commit_author').$type<{ name: string; email: string }>(),
  /** The doctor's last report on the repository, with its time. */
  doctor: jsonb('doctor').$type<DoctorReport>(),
  /** How the repository publishes a release, as the doctor last read it. */
  publishMode: text('publish_mode', { enum: ['changesets', 'tag', 'none'] }),
  /** The commit of the integration branch the checks in `checksProven` passed on. */
  checksProvenSha: text('checks_proven_sha'),
  /** The saved checks a proof ran and saw pass, each with its result; one the owner typed is not here. */
  checksProven: jsonb('checks_proven').$type<ProvenCheck[]>().notNull().default([]),
  /** The last proof of proposed checks, running or finished. */
  checksProof: jsonb('checks_proof').$type<StoredProof>(),
  /** The last completed proof of the checks on each sandbox provider; no entry means never tried there. */
  checksProofByProvider: jsonb('checks_proof_by_provider')
    .$type<ProviderProofs>()
    .notNull()
    .default({}),
  /**
   * The checks run on the merge of the work with the integration branch, after the checks above:
   * `[{ name, command }]`. Empty means none.
   */
  integrationChecks: jsonb('integration_checks')
    .$type<{ name: string; command: string; artifacts?: string[] }[]>()
    .notNull()
    .default([]),
  /** The commit of the integration branch the checks in `integrationChecksProven` passed on. */
  integrationChecksProvenSha: text('integration_checks_proven_sha'),
  /** The saved integration checks a proof ran and saw pass, each with its result. */
  integrationChecksProven: jsonb('integration_checks_proven')
    .$type<ProvenCheck[]>()
    .notNull()
    .default([]),
  /** The last proof of proposed integration checks, running or finished. */
  integrationChecksProof: jsonb('integration_checks_proof').$type<StoredProof>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A plan: a goal the owner wrote for a repository, broken by an agent into issues. The owner edits the
 * items and decides which become real issues on GitHub, and whether they start at once.
 */
export const plan = pgTable('plan', {
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  id: serial('id').primaryKey(),
  repository: text('repository').notNull(),
  goal: text('goal').notNull(),
  status: text('status', { enum: ['planning', 'ready', 'failed', 'created'] })
    .notNull()
    .default('planning'),
  summary: text('summary').notNull().default(''),
  error: text('error'),
  costUsd: real('cost_usd').notNull().default(0),
  /** The GitHub milestone the issues were gathered under, once created. */
  milestoneNumber: integer('milestone_number'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const planItem = pgTable('plan_item', {
  filingAt: timestamp('filing_at', { withTimezone: true }),
  id: serial('id').primaryKey(),
  planId: integer('plan_id')
    .notNull()
    .references(() => plan.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  selected: boolean('selected').notNull().default(true),
  issueNumber: integer('issue_number'),
  issueUrl: text('issue_url'),
  /** True once the `factory` label is on the issue, which is what starts the work. */
  started: boolean('started').notNull().default(false),
})

/**
 * A conversation of the owner with the factory's assistant. The messages are kept in the shape the page
 * renders them (`UIMessage`: an id, a role and parts), so a conversation is reopened exactly as it was,
 * tool calls included.
 */
export const chat = pgTable('chat', {
  id: text('id').primaryKey(),
  title: text('title').notNull().default(''),
  pinned: boolean('pinned').notNull().default(false),
  /** The model the owner chose for it: `openrouter` or `codex`, which picks the agent. */
  model: text('model').notNull().default('openrouter'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const chatMessage = pgTable(
  'chat_message',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => chat.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    id: text('id').notNull(),
    role: text('role', { enum: ['user', 'assistant', 'system'] }).notNull(),
    parts: jsonb('parts').$type<Record<string, unknown>[]>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.chatId, table.position] })],
)

/**
 * What the owner chose in the panel and the factory reads when a run starts, one row for each: which agent
 * builds, plans and reviews. A setting that is not here falls back to the environment, then to the default,
 * so the panel changes the factory without a restart and the environment still works as it did.
 */
export const setting = pgTable('setting', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Every change of the agent settings, oldest first: which role, which field, from what to what, and when.
 * `setting` keeps only the latest choice; this keeps the proof that a pass ran under one. A null is the
 * agent's own default.
 */
export const agentSettingChange = pgTable('agent_setting_change', {
  id: serial('id').primaryKey(),
  role: text('role', {
    enum: ['builder', 'planner', 'reviewer', 'merger', 'security', 'lens'],
  }).notNull(),
  field: text('field', { enum: ['engine', 'model', 'effort'] }).notNull(),
  oldValue: text('old_value'),
  newValue: text('new_value'),
  /** Who changed it. The panel has one owner, so it is always `owner`. */
  actor: text('actor').notNull().default('owner'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A fact the factory keeps for the knowledge base: one an agent left with `LEARNED:`, or the verdict of a run
 * that found nothing to change. Runs only insert; the main process writes the pending ones to the memory
 * branch of the knowledge repository and marks them with the commit, so there is one writer. The same text
 * in the same project is kept once.
 */
export const knowledgeNote = pgTable(
  'knowledge_note',
  {
    id: serial('id').primaryKey(),
    /** The project the note is about, owner/name. */
    repository: text('repository').notNull(),
    kind: text('kind', { enum: ['learned', 'no-change', 'review-pattern'] }).notNull(),
    body: text('body').notNull(),
    bodyHash: text('body_hash').notNull(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    issueNumber: integer('issue_number').notNull(),
    baseSha: text('base_sha'),
    /** The tasks a `review-pattern` note comes from; `taskId` is the first of them. Empty for the other kinds. */
    sourceTasks: jsonb('source_tasks')
      .$type<{ taskId: number; issueNumber: number }[]>()
      .notNull()
      .default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    committedSha: text('committed_sha'),
    committedAt: timestamp('committed_at', { withTimezone: true }),
  },
  (table) => [unique('knowledge_note_once').on(table.repository, table.bodyHash)],
)

/**
 * What the knowledge curator decided about a group of a project's notes (`knowledge/curator.ts`), one row per
 * group and mode. `trial` rows only record. An `auto` row of `merge` or `promote` starts `pending`: only
 * `knowledge-sync` applies it, so there is one writer. A promotion is proposed once per group of notes and
 * knowledge repository: the unique key keeps a group whose pull request was closed unmerged from being proposed again.
 */
export const knowledgeCuration = pgTable(
  'knowledge_curation',
  {
    id: serial('id').primaryKey(),
    knowledgeRepository: text('knowledge_repository').notNull(),
    /** The project the notes are about, owner/name. */
    repository: text('repository').notNull(),
    action: text('action', { enum: ['merge', 'promote', 'keep', 'error'] }).notNull(),
    mode: text('mode', { enum: ['trial', 'auto'] }).notNull(),
    /** What identifies the group: a hash of the action and the sorted paths of its notes. */
    groupKey: text('group_key').notNull(),
    status: text('status', {
      enum: ['recorded', 'pending', 'applied', 'stale', 'proposed', 'closed', 'merged'],
    }).notNull(),
    /** The memory commit the decision was read from. */
    memorySha: text('memory_sha'),
    detail: jsonb('detail').notNull(),
    commitSha: text('commit_sha'),
    pullNumber: integer('pull_number'),
    pullUrl: text('pull_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('knowledge_curation_once').on(
      t.knowledgeRepository,
      t.repository,
      t.mode,
      t.action,
      t.groupKey,
    ),
    index('knowledge_curation_status').on(t.status, t.id),
  ],
)

/**
 * A question an agent needed answered and the knowledge base did not: the same question (by whitespace-normalised
 * text) in the same project is one row, and `knowledge_gap_task` says which tasks asked it. `open` until the owner
 * marks it `answered` or `dismissed`.
 */
export const knowledgeGap = pgTable(
  'knowledge_gap',
  {
    id: serial('id').primaryKey(),
    /** The project the question is about, owner/name. */
    repository: text('repository').notNull(),
    question: text('question').notNull(),
    questionHash: text('question_hash').notNull(),
    status: text('status', { enum: ['open', 'answered', 'dismissed'] })
      .notNull()
      .default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => [unique('knowledge_gap_once').on(table.repository, table.questionHash)],
)

/** One task that asked a gap, with the role that did and the commit it started from. */
export const knowledgeGapTask = pgTable(
  'knowledge_gap_task',
  {
    id: serial('id').primaryKey(),
    gapId: integer('gap_id')
      .notNull()
      .references(() => knowledgeGap.id, { onDelete: 'cascade' }),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    issueNumber: integer('issue_number').notNull(),
    role: text('role', { enum: ['builder'] }).notNull(),
    baseSha: text('base_sha'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique('knowledge_gap_task_once').on(table.gapId, table.taskId)],
)

/**
 * Each time the factory put a slice of the knowledge base in an agent's sandbox: at the start, and again
 * whenever the base moved while the agent worked. It is what makes a run's knowledge auditable, since the
 * base can change under a run that lasts half an hour.
 */
export const knowledgeDelivery = pgTable('knowledge_delivery', {
  id: serial('id').primaryKey(),
  taskId: integer('task_id').references(() => task.id),
  planId: integer('plan_id').references(() => plan.id, { onDelete: 'cascade' }),
  /** The project the slice was cut for. */
  project: text('project').notNull(),
  knowledgeRepository: text('knowledge_repository').notNull(),
  knowledgeSha: text('knowledge_sha').notNull(),
  memorySha: text('memory_sha'),
  files: integer('files').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A failure the promotion watch filed: one issue per repository, check and failure signature, so the same
 * failure on a later commit is a comment on its issue rather than a second issue. `lastSha` is the head
 * commit it was last reported on, which keeps a pass from saying it twice. `issueNumber` is empty while the
 * issue is being opened: the row is taken first so that two passes cannot open two.
 */
export const promotionFinding = pgTable(
  'promotion_finding',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    checkName: text('check_name').notNull(),
    signature: text('signature').notNull(),
    issueNumber: integer('issue_number'),
    issueUrl: text('issue_url'),
    /** Whether the issue went to the factory's agents (`factory` label) or to a person. */
    forFactory: boolean('for_factory').notNull(),
    lastSha: text('last_sha').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('promotion_finding_unique').on(table.repository, table.checkName, table.signature),
  ],
)

/**
 * A stopped line (`line/`): something that blocks every task of a repository at once, such as a red
 * promotion. While it is open no new run of the repository starts and nothing of it integrates but its fix,
 * which is one issue for all the failures. It ends only when the blocked surface is green again.
 */
export const lineIncident = pgTable(
  'line_incident',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    cause: text('cause', { enum: ['promotion_red', 'mass_failure'] }).notNull(),
    /** What is blocked, as a person reads it: `workspace -> develop`, or the failure signature. */
    surface: text('surface').notNull(),
    /** The issue of the fix now on its way. */
    issueNumber: integer('issue_number').notNull(),
    issueUrl: text('issue_url').notNull(),
    /** The head the failures were last read on. */
    lastSha: text('last_sha').notNull(),
    /** How many fix issues the incident has had: one more each time a fix integrated and the line stayed red. */
    attempts: integer('attempts').notNull().default(1),
    status: text('status', { enum: ['open', 'escalated', 'resolved'] })
      .notNull()
      .default('open'),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('line_incident_one_per_repository')
      .on(table.repository)
      .where(sql`${table.status} <> 'resolved'`),
  ],
)

/**
 * One day of one indicator the factory keeps about itself (`metrics/config.ts`), for one repository or for
 * all of them (`*`): the mean of what was observed that day and how many observations made it. The
 * `measure` cron writes it again on every pass for the days it still covers.
 */
export const metricPoint = pgTable(
  'metric_point',
  {
    metric: text('metric').notNull(),
    repository: text('repository').notNull(),
    /** `YYYY-MM-DD`, in UTC. */
    day: text('day').notNull(),
    value: real('value').notNull(),
    samples: integer('samples').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.metric, t.repository, t.day] })],
)

/**
 * A control-band rule an indicator broke on a day, recorded once. `tier` says what it led to: `log` only this
 * row, `show` this row and the panel, `act` an issue as well (`issueUrl`, or `error` when opening it failed).
 */
export const metricSignal = pgTable(
  'metric_signal',
  {
    id: serial('id').primaryKey(),
    metric: text('metric').notNull(),
    repository: text('repository').notNull(),
    day: text('day').notNull(),
    rule: text('rule').notNull(),
    tier: text('tier', { enum: ['log', 'show', 'act'] }).notNull(),
    value: real('value').notNull(),
    mean: real('mean').notNull(),
    sd: real('sd').notNull(),
    issueUrl: text('issue_url'),
    error: text('error'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('metric_signal_once').on(t.metric, t.repository, t.day, t.rule)],
)

/**
 * What the coordinator recognises as an exception of a task (`coordinator/exceptions.ts`), and the three of
 * a repository's release train (`coordinator/release-train.ts`): work ready for a release, the one retry of a
 * refused release on the same head, a red release branch that holds the train, and an integration branch
 * red for too long while it holds tasks (`base_red`). A failure whose reason the coordinator acts on is its own
 * kind: checks still red after the attempts (`checks_red`), checks failing only on the combined work
 * (`checks_red_on_merge`), a run out of time (`out_of_time`) and an agent that
 * changed nothing (`no_change`) and a merge of the integration branch with no agent that conflicted
 * (`base_conflict`); any other is a `failure`. A handoff of integrated work after its automatic runs is its own kind
 * too: a pull request that still conflicts with its base (`pull_conflict`), a base that passes the checks blamed on
 * it again (`base_fixed`) and required checks that still fail (`ci_red`). A red security check, or anything that
 * would ignore an advisory, lower a level or skip a check, is a `security` exception (#241). A `review_plateau`
 * whose last three rounds a judge found to be instances of one defect class is a `review_same_defect` (#1354).
 */
export const EXCEPTION_KINDS = [
  'checks_unchanged',
  'review_plateau',
  'review_same_defect',
  'review_unusable',
  'handoff',
  'stalled',
  'orphaned',
  'environment',
  'failure',
  'checks_red',
  'checks_red_on_merge',
  'out_of_time',
  'no_change',
  'unknown',
  'release_ready',
  'release_retry',
  'release_blocked',
  'queue_blocked',
  'base_red',
  'base_conflict',
  'pull_conflict',
  'base_fixed',
  'ci_red',
  'checks_broke_after_review',
  'publication_stalled',
  'builder_question',
  'security',
] as const

/**
 * The closed set of actions the coordinator decides between (`coordinator/decide.ts`). `fix_base` files the
 * fix of a red integration branch as an issue of its repository; `merge_base` queues the run that merges the
 * integration branch into the task's branch with no agent; `redesign` writes a design change into the issue that
 * removes a defect class the review keeps finding; `wait` reads a fact again on the next passes.
 */
export const COORDINATOR_ACTIONS = [
  'send_back',
  'review_again',
  'retry_from_finding',
  'scope',
  'redesign',
  'release',
  'prioritise',
  'fix_base',
  'merge_base',
  'rerun_checks',
  'answer',
  'blocked_by',
  'resolve_elsewhere',
  'wait',
  'escalate',
] as const

/**
 * What became of a decision: `applied` went through the panel's own action, `trial` was only recorded
 * because the coordinator runs in trial mode, `refused` was refused by the transition table, `failed` threw,
 * `escalated` left the task with a person, and `deferred` is a `wait`: the first pass that could not read a fact,
 * kept so a later pass knows how long it has been unreadable.
 */
export const COORDINATOR_OUTCOMES = [
  'applied',
  'trial',
  'refused',
  'failed',
  'escalated',
  'deferred',
] as const

/**
 * One decision of the coordinator, applied or not, so every action taken with nobody watching can be read
 * afterwards. One exception gets one decision per head of the task, besides the trial one: a later pass that
 * sees it again on the same commit records nothing. A release belongs to a repository, not a task: it is
 * recorded on the repository's oldest task with integrated work, and its head is the pre-release branch's.
 */
export const coordinatorAction = pgTable(
  'coordinator_action',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    exceptionKind: text('exception_kind', { enum: EXCEPTION_KINDS }).notNull(),
    /** The head the exception was seen on, or `none` for a task that never pushed. */
    headSha: text('head_sha').notNull(),
    action: text('action', { enum: COORDINATOR_ACTIONS }).notNull(),
    /** Why, as a person reads it. */
    reason: text('reason').notNull(),
    /** What a model drafted for the action (`scope`), or the answer it gave that did not parse. */
    draft: jsonb('draft'),
    outcome: text('outcome', { enum: COORDINATOR_OUTCOMES }).notNull(),
    costUsd: real('cost_usd').notNull().default(0),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  // A trial decision applied nothing, so it leaves the head free for the one `auto` applies, and a deferred one
  // leaves it free for the escalation that follows it.
  (t) => [
    uniqueIndex('coordinator_action_once_per_head')
      .on(t.taskId, t.exceptionKind, t.headSha)
      .where(sql`${t.outcome} not in ('trial', 'deferred')`),
  ],
)

/**
 * A failure that repeated across tasks and the issue the coordinator filed for it on the factory's own
 * repository (`coordinator/evolve.ts`), or a red integration branch and the issue that fixes it on its repository
 * (`coordinator/base-fix.ts`, a signature that starts with `base_red:`): one row per signature, so it is filed once. The row is written
 * before the issue is opened and removed when opening fails, so two passes never file the same signature.
 * When the issue has been closed for a week, both counts and `measured_at` are recorded.
 */
export const failureSignature = pgTable(
  'failure_signature',
  {
    id: serial('id').primaryKey(),
    signature: text('signature').notNull(),
    /** The repository the issue was filed on. */
    repository: text('repository').notNull(),
    /** Empty only while the issue is being opened. */
    issueNumber: integer('issue_number'),
    filedAt: timestamp('filed_at', { withTimezone: true }).notNull().defaultNow(),
    /** The signature's events in the week before `filed_at`, and in the week after the issue closed. */
    countBefore: integer('count_before'),
    countAfter: integer('count_after'),
    measuredAt: timestamp('measured_at', { withTimezone: true }),
  },
  // One signature per repository: the improver's `improve:<kind>:<target>` can be the same in two of them.
  (t) => [uniqueIndex('failure_signature_repository_signature').on(t.repository, t.signature)],
)

/**
 * A class of defect the reviewer found as blocking on enough tasks of one repository (`coordinator/review-pattern.ts`).
 * One row per repository and normalised class. `note_id` is the `review-pattern` note written for it (none in `trial`);
 * the counts are the distinct tasks the class blocked in the 30 days before and after that note was written.
 */
export const reviewPattern = pgTable(
  'review_pattern',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    classKey: text('class_key').notNull(),
    /** The class in the reviewer's own words, from the first finding. */
    className: text('class_name').notNull(),
    /** What the reviewer said of the class, from a representative finding. */
    invariant: text('invariant').notNull(),
    taskIds: jsonb('task_ids').$type<number[]>().notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    noteId: integer('note_id').references(() => knowledgeNote.id),
    proposalUrl: text('proposal_url'),
    countBefore: integer('count_before'),
    countAfter: integer('count_after'),
    measuredAt: timestamp('measured_at', { withTimezone: true }),
  },
  (table) => [unique('review_pattern_once').on(table.repository, table.classKey)],
)

/** What the scheduler decides: the order of the queued runs, and whether an issue is ready to build. */
export const SCHEDULER_DECISION_KINDS = ['order', 'readiness'] as const

/**
 * One decision of the scheduler (`scheduler/`), applied or not. An `order` row is the place a queued run was
 * given (its head is the `available_at` it gets) with the reasons; a `readiness` row is the verdict on an
 * issue, its head a hash of the title and body it read, so the assistant judges each version of an issue once.
 * `mode` is the scheduler's mode when it decided: in `trial` nothing was applied.
 */
export const schedulerDecision = pgTable(
  'scheduler_decision',
  {
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    kind: text('kind', { enum: SCHEDULER_DECISION_KINDS }).notNull(),
    mode: text('mode', { enum: ['trial', 'auto'] }).notNull(),
    head: text('head').notNull(),
    detail: jsonb('detail').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('scheduler_decision_readiness_once')
      .on(t.taskId, t.kind, t.head)
      .where(sql`${t.kind} = 'readiness'`),
    index('scheduler_decision_task_kind').on(t.taskId, t.kind, t.id),
  ],
)

/**
 * The review of one pull request the factory did not open, at one head commit. The row is the claim: a
 * redelivery or a second `synchronize` for the same commit finds it and queues nothing.
 */
export const externalReview = pgTable(
  'external_review',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    pullNumber: integer('pull_number').notNull(),
    headSha: text('head_sha').notNull(),
    /** The branch the pull request targets, which the diff is read against. */
    baseRef: text('base_ref').notNull(),
    /** The fork the head is in, or the repository itself. */
    headRepository: text('head_repository').notNull(),
    author: text('author').notNull(),
    authorAssociation: text('author_association').notNull(),
    /** Written by the pull request's author: it reaches the reviewer by file, as data. */
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status', { enum: ['queued', 'running', 'posted', 'skipped', 'failed'] })
      .notNull()
      .default('queued'),
    detail: text('detail'),
    costUsd: real('cost_usd'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('external_review_pull_sha').on(t.repository, t.pullNumber, t.headSha)],
)

/** What the improver (`improver/`) decided for one repository on one pass. */
export const IMPROVER_OUTCOMES = ['proposed', 'nothing_found', 'skipped', 'error'] as const

export const improverDecision = pgTable(
  'improver_decision',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    kind: text('kind').notNull(),
    mode: text('mode', { enum: ['trial', 'auto'] }).notNull(),
    outcome: text('outcome', { enum: IMPROVER_OUTCOMES }).notNull(),
    reason: text('reason').notNull(),
    /** `improve:<kind>:<target>`, for a proposal. */
    signature: text('signature'),
    /** The issue filed, in `auto`. */
    issueNumber: integer('issue_number'),
    /** What the scout proposed: title, body, target and evidence. */
    proposal: jsonb('proposal'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('improver_decision_repository').on(t.repository, t.id)],
)

/** One browser. A null person is the owner. The endpoint is the browser's address at its push service. */
export const pushSubscription = pgTable('push_subscription', {
  id: serial('id').primaryKey(),
  endpoint: text('endpoint').notNull().unique(),
  personId: integer('person_id').references(() => panelPerson.id, { onDelete: 'cascade' }),
  allRequests: boolean('all_requests').notNull().default(false),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  /** Read from the user agent, so the owner can tell the devices apart. */
  label: text('label').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
})

/**
 * A push that reached one device: the item (`<task id>:<kind>`) and the time it appeared. The unique
 * index is the claim that makes a message go once per item and device, whatever number of passes run.
 */
export const pushSent = pgTable(
  'push_sent',
  {
    id: serial('id').primaryKey(),
    identity: text('identity').notNull(),
    itemAt: timestamp('item_at', { withTimezone: true }).notNull(),
    subscriptionId: integer('subscription_id')
      .notNull()
      .references(() => pushSubscription.id, { onDelete: 'cascade' }),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
    /** Non-null until the browser confirms display. Existing deliveries and baselines stay complete. */
    retryAt: timestamp('retry_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('push_sent_item').on(t.identity, t.itemAt, t.subscriptionId)],
)

/**
 * The GitHub checks of a task's pull request, as the `integrate-after-ci` cron last read them: one row per task,
 * replaced by each read. It belongs to the commit it names (`headSha`, the pull request's head on GitHub) and to the
 * pull request it was read from, so the panel shows it only while both are still the task's. `checkedAt` is when the
 * read began: a read that began earlier never replaces a later one.
 */
export const pullRequestCi = pgTable('pull_request_ci', {
  taskId: integer('task_id')
    .primaryKey()
    .references(() => task.id, { onDelete: 'cascade' }),
  pullRequestUrl: text('pull_request_url').notNull(),
  headSha: text('head_sha').notNull(),
  pullState: text('pull_state', { enum: ['open', 'closed', 'merged'] }).notNull(),
  checks: jsonb('checks')
    .$type<
      {
        name: string
        state: 'running' | 'passed' | 'failed'
        url: string | null
      }[]
    >()
    .notNull(),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
})

/**
 * When the board's CI read of a task's pull request was last tried, whether it succeeded or not: the pass
 * takes the tasks tried longest ago, so a read that keeps failing never keeps its place (#1144).
 */
export const pullRequestCiAttempt = pgTable('pull_request_ci_attempt', {
  taskId: integer('task_id')
    .primaryKey()
    .references(() => task.id, { onDelete: 'cascade' }),
  attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull(),
})

/** A repository whose installation token was refused to the board's CI read, left alone until `retryAt` (#1144). */
export const pullRequestCiCooldown = pgTable('pull_request_ci_cooldown', {
  repository: text('repository').primaryKey(),
  retryAt: timestamp('retry_at', { withTimezone: true }).notNull(),
})

/**
 * One release check round (`release-check/`): a team of agents uses one released version on staging as an end
 * user would. Only blocked rounds can be retried. At most one round per repository runs at a time.
 */
export const releaseCheckRound = pgTable(
  'release_check_round',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    tag: text('tag').notNull(),
    /** The commit the tag points at, the one staging is deployed from. */
    sha: text('sha').notNull(),
    mode: text('mode', { enum: ['trial', 'auto'] }).notNull(),
    state: text('state', { enum: ROUND_STATES }).notNull().default('running'),
    /** The releases delivered since the last round and never tested: their changes are in this one. */
    skippedTags: jsonb('skipped_tags').$type<string[]>().notNull().default([]),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** Why a round was blocked or incomplete. */
    reason: text('reason'),
  },
  (t) => [
    uniqueIndex('release_check_round_repository_tag')
      .on(t.repository, t.tag)
      .where(sql`${t.state} <> 'blocked'`),
    uniqueIndex('release_check_round_one_running')
      .on(t.repository)
      .where(sql`${t.state} = 'running'`),
  ],
)

/** One journey of a round: what an end user does, the oracle written before it ran, and what was seen. */
export const releaseCheckJourney = pgTable(
  'release_check_journey',
  {
    id: serial('id').primaryKey(),
    roundId: integer('round_id')
      .notNull()
      .references(() => releaseCheckRound.id),
    /** The journey's key in `JOURNEYS`. */
    journey: text('journey').notNull(),
    state: text('state', { enum: JOURNEY_STATES }).notNull().default('planned'),
    /** What the user must see, copied when the round started so a later edit of the list does not change it. */
    oracle: text('oracle').notNull(),
    observed: text('observed'),
    /** Screenshots, network answers and stage histories, by reference. */
    evidence: jsonb('evidence').$type<Record<string, unknown>[]>().notNull().default([]),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('release_check_journey_round_journey').on(t.roundId, t.journey)],
)

/**
 * A screenshot an agent kept of a release check pass, as it was taken. An `evidence` entry of a journey or a finding
 * names it by id. It is shown only in the panel: nothing redacts an image, so it never goes into an issue.
 */
export const releaseCheckShot = pgTable(
  'release_check_shot',
  {
    id: serial('id').primaryKey(),
    roundId: integer('round_id')
      .notNull()
      .references(() => releaseCheckRound.id),
    /** The pass that kept it: `journey:<key>`, `explorer` or `reproduce:<finding id>`. */
    pass: text('pass').notNull(),
    /** The file name the agent gave it. */
    name: text('name').notNull(),
    png: bytea('png').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('release_check_shot_round').on(t.roundId, t.id)],
)

/** Something a release check agent saw go wrong, and what became of it (`FINDING_STATES`). */
export const releaseCheckFinding = pgTable(
  'release_check_finding',
  {
    id: serial('id').primaryKey(),
    roundId: integer('round_id')
      .notNull()
      .references(() => releaseCheckRound.id),
    /** The journey it was seen in, or the role of the agent that explored. */
    source: text('source').notNull(),
    title: text('title').notNull(),
    severity: text('severity', { enum: SEVERITIES }).notNull(),
    steps: text('steps').notNull(),
    expected: text('expected').notNull(),
    actual: text('actual').notNull(),
    evidence: jsonb('evidence').$type<Record<string, unknown>[]>().notNull().default([]),
    state: text('state', { enum: FINDING_STATES }).notNull().default('found'),
    /** The filing key uses journey and symptom, or symptom and surface for exploration. */
    signature: text('signature').notNull(),
    /** The issue filed for it, or the open one that already said it. */
    issueNumber: integer('issue_number'),
    /** This duplicate settled locally without publishing a comment on the closed issue. */
    commentSuppressed: boolean('comment_suppressed').notNull().default(false),
    /** The round that last looked for a filed finding again. */
    checkedRoundId: integer('checked_round_id').references(() => releaseCheckRound.id),
    /** The policy the trust layer's guard refused its issue or comment under, when it was held for that (#2019). */
    refusedPolicy: text('refused_policy'),
    /** The guard's reason for that refusal, redacted; never the text that was refused. */
    refusedReason: text('refused_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('release_check_finding_round').on(t.roundId, t.id),
    index('release_check_finding_signature').on(t.signature),
  ],
)

/**
 * One judge's verdict on one finished agent pass (`scoring/`, #1098). A scorer judges a pass at most once.
 * `judged` is false for a label that says the judge could not tell and for an answer that did not parse, so
 * neither counts in the pass rate. `proposal_id` names the proposal that covers a failed verdict.
 */
export const scorerVerdict = pgTable(
  'scorer_verdict',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => agentRun.id),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id),
    scorer: text('scorer').notNull(),
    role: text('role').notNull(),
    outcome: text('outcome', { enum: ['judged', 'error'] }).notNull(),
    /** The label the judge answered; null for an error. */
    label: text('label'),
    score: real('score'),
    judged: boolean('judged').notNull(),
    /** A judged label under the passing score. */
    failed: boolean('failed').notNull(),
    reason: text('reason').notNull(),
    cause: text('cause'),
    /** The model that judged, and what the verdict cost. */
    judgeModel: text('judge_model').notNull(),
    /**
     * The hash of the instructions the judge had (`instructionsFingerprint`, #1235); null for a verdict recorded
     * before it was kept. Only a failure of the judge a calibration ran for files an issue.
     */
    fingerprint: text('fingerprint'),
    /**
     * The probability of the scorer's passing labels and the judge's own confidence, from a judge that gives them
     * (the Decisions API, #1706); null for a text judge. The verdict's span carries the probability as its score.
     */
    passProbability: real('pass_probability'),
    confidence: real('confidence'),
    costUsd: real('cost_usd'),
    proposalId: integer('proposal_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('scorer_verdict_run_scorer').on(t.runId, t.scorer),
    index('scorer_verdict_scorer_role').on(t.scorer, t.role, t.id),
  ],
)

/**
 * A request of the owner to judge the passes of a period with one scorer (#1101), at a sample of its own. The
 * cron takes it a few verdicts a pass; `done_at` is set once no pass of the period is left for it to judge.
 */
export const scorerBackfill = pgTable(
  'scorer_backfill',
  {
    id: serial('id').primaryKey(),
    scorer: text('scorer').notNull(),
    fromAt: timestamp('from_at', { withTimezone: true }).notNull(),
    toAt: timestamp('to_at', { withTimezone: true }).notNull(),
    sample: integer('sample').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [index('scorer_backfill_pending').on(t.doneAt, t.id)],
)

/**
 * A label of one pass for one scorer (#1235), from the scorer's own judged labels: the calibration set a judge is
 * compared with. One per pass and scorer; a new label replaces the old one, with who gave it and when. `source` is
 * `person` for the owner's label and `outcome` for one read from what happened to the pass afterwards (#1659); a
 * person's label always wins over an outcome one.
 */
export const scorerCalibrationLabel = pgTable(
  'scorer_calibration_label',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => agentRun.id),
    scorer: text('scorer').notNull(),
    label: text('label').notNull(),
    labelledBy: text('labelled_by').notNull(),
    labelledAt: timestamp('labelled_at', { withTimezone: true }).notNull().defaultNow(),
    source: text('source', { enum: ['person', 'outcome'] })
      .notNull()
      .default('person'),
  },
  (t) => [uniqueIndex('scorer_calibration_label_run_scorer').on(t.runId, t.scorer)],
)

/**
 * One calibration run of a scorer (#1235): its judge, on `judge_model` and the instructions whose hash is
 * `fingerprint`, judges the labelled set as it was when the run was queued. `done_at` is set once every entry has
 * an answer; a run whose model or instructions are no longer the scorer's is stale.
 */
export const scorerCalibration = pgTable(
  'scorer_calibration',
  {
    id: serial('id').primaryKey(),
    scorer: text('scorer').notNull(),
    judgeModel: text('judge_model').notNull(),
    fingerprint: text('fingerprint').notNull(),
    /** `owner` when the owner asked for it, `stale` when a change of the judge queued it. */
    requestedBy: text('requested_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    doneAt: timestamp('done_at', { withTimezone: true }),
    /** The failing and passing outcome labels the run drew (#1826); null for a run queued before it counted them. */
    drawnFailing: integer('drawn_failing'),
    drawnPassing: integer('drawn_passing'),
  },
  (t) => [index('scorer_calibration_scorer').on(t.scorer, t.id)],
)

/**
 * One entry of a calibration run: the person's label copied when the run was queued, and the judge's answer once
 * asked (`outcome` null until then). `error` is an answer that did not read or a pass with no steps left.
 */
export const scorerCalibrationResult = pgTable(
  'scorer_calibration_result',
  {
    id: serial('id').primaryKey(),
    calibrationId: integer('calibration_id')
      .notNull()
      .references(() => scorerCalibration.id, { onDelete: 'cascade' }),
    runId: integer('run_id')
      .notNull()
      .references(() => agentRun.id),
    role: text('role').notNull(),
    humanLabel: text('human_label').notNull(),
    outcome: text('outcome', { enum: ['judged', 'error'] }),
    judgeLabel: text('judge_label'),
    reason: text('reason'),
    /**
     * The probability of the scorer's passing labels, from a judge that gives one (#1706); null for a text judge. Its
     * verdict span carries it as the score (#1838).
     */
    passProbability: real('pass_probability'),
    costUsd: real('cost_usd'),
    judgedAt: timestamp('judged_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('scorer_calibration_result_entry').on(t.calibrationId, t.runId)],
)

/** What became of one request for a scorer's calibration in LoopTrace (#1670). */
export const LOOPTRACE_CALIBRATION_OUTCOMES = ['answered', 'refused', 'unreached'] as const

/**
 * One request of the `self-improve` cron for a scorer's calibration in LoopTrace (#1670): its verdicts, sent as
 * `eval.<scorer>.label`, against the outcome of each pass, over `from_at` to `to_at`, for the judge on
 * `judge_model` with the instructions whose hash is `fingerprint`. `answered` keeps LoopTrace's figures,
 * `refused` an answer the factory does not trust (the evaluator runs on its own) and `unreached` why LoopTrace
 * gave none. `judge_model_seen` and `prompt_hash_seen` are what LoopTrace says it calibrated, null for the rule
 * evaluator the factory keeps there.
 */
export const scorerLooptraceCalibration = pgTable(
  'scorer_looptrace_calibration',
  {
    id: serial('id').primaryKey(),
    scorer: text('scorer').notNull(),
    judgeModel: text('judge_model').notNull(),
    fingerprint: text('fingerprint').notNull(),
    outcome: text('outcome', { enum: LOOPTRACE_CALIBRATION_OUTCOMES }).notNull(),
    reason: text('reason').notNull(),
    fromAt: timestamp('from_at', { withTimezone: true }).notNull(),
    toAt: timestamp('to_at', { withTimezone: true }).notNull(),
    evaluatorId: text('evaluator_id'),
    /**
     * The LoopTrace evaluator the request was for, the judge's own (`judgeEvaluatorName`, #1706); null for one asked
     * of the evaluator every judge of the scorer shared before, which no judge may be trusted by.
     */
    evaluatorName: text('evaluator_name'),
    looptraceId: text('looptrace_id'),
    judgeModelSeen: text('judge_model_seen'),
    promptHashSeen: text('prompt_hash_seen'),
    n: integer('n'),
    abstained: integer('abstained'),
    agreement: real('agreement'),
    kappa: real('kappa'),
    kappaStandardError: real('kappa_standard_error'),
    falsePassRate: real('false_pass_rate'),
    abstentionRate: real('abstention_rate'),
    truncated: boolean('truncated'),
    /**
     * The LoopTrace the request went to (#1884), the host of the trace base as `trace_sent` records it: a request to
     * one LoopTrace never holds back nor decides for another. Null for a request recorded before it was kept.
     */
    destination: text('destination'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('scorer_looptrace_calibration_scorer').on(t.scorer, t.id)],
)

/**
 * Where the one run of a native evaluator over the passes that already have a truth stands (#1754): `asked` while a
 * request is out (or its answer was lost: it is never asked again, so the judge is not spent twice), `running` while
 * LoopTrace's job runs, `deferred` until `retry_at` after a 429 or an error LoopTrace answered, `ran` once done.
 */
export const LOOPTRACE_RUN_STATES = ['asked', 'running', 'deferred', 'ran', 'failed'] as const

/**
 * The run of one native evaluator (#1754), one row per evaluator name, beside its calibration requests in
 * `scorer_looptrace_calibration` and keyed the same way. No row: never run. `through_run_id` is the last pass whose
 * trace was sent, so a run deferred midway goes on from there; `asked` counts the trace ids sent; `total`, `written`
 * and `skipped` add up LoopTrace's answers.
 */
export const scorerLooptraceRun = pgTable('scorer_looptrace_run', {
  id: serial('id').primaryKey(),
  scorer: text('scorer').notNull(),
  judgeModel: text('judge_model').notNull(),
  fingerprint: text('fingerprint').notNull(),
  evaluatorName: text('evaluator_name').notNull().unique(),
  evaluatorId: text('evaluator_id').notNull(),
  state: text('state', { enum: LOOPTRACE_RUN_STATES }).notNull(),
  reason: text('reason').notNull().default(''),
  fromAt: timestamp('from_at', { withTimezone: true }).notNull(),
  toAt: timestamp('to_at', { withTimezone: true }).notNull(),
  throughRunId: integer('through_run_id'),
  asked: integer('asked').notNull().default(0),
  jobId: text('job_id'),
  total: integer('total'),
  written: integer('written'),
  skipped: integer('skipped'),
  truncated: boolean('truncated'),
  retryAt: timestamp('retry_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const PROPOSAL_OUTCOMES = ['proposed', 'skipped', 'error'] as const

/**
 * A proposal the failures of one scorer and role led to (#1100): in `auto` an issue on the factory's own
 * repository, in `trial` only this row. `verdict_ids` are the failed verdicts it lists.
 */
export const improvementProposal = pgTable(
  'improvement_proposal',
  {
    id: serial('id').primaryKey(),
    scorer: text('scorer').notNull(),
    role: text('role').notNull(),
    mode: text('mode', { enum: ['trial', 'auto'] }).notNull(),
    outcome: text('outcome', { enum: PROPOSAL_OUTCOMES }).notNull(),
    reason: text('reason').notNull(),
    /** `self-improve:<scorer>:<role>:<oldest verdict>`, the claim its issue is filed by. */
    signature: text('signature').notNull(),
    issueNumber: integer('issue_number'),
    verdictIds: jsonb('verdict_ids').$type<number[]>().notNull(),
    /** The share of judged verdicts of the scorer and role that passed when it was proposed. */
    passRate: real('pass_rate'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('improvement_proposal_scorer_role').on(t.scorer, t.role, t.id)],
)

/** The roles a person in the panel may hold (#1192). The owner is not one: it comes only from the environment. */
export const PERSON_ROLES = ['requester', 'pm', 'viewer'] as const
export const PERSON_PROVIDERS = ['github', 'google'] as const

/**
 * A person the owner lets into the panel (#1192): a GitHub account by its numeric id (never the login, which a
 * rename frees for someone else) or a Google address, lower case, with one role. `label` is what the owner typed
 * or the login GitHub answered, only to tell the rows apart.
 */
export const panelPerson = pgTable(
  'panel_person',
  {
    id: serial('id').primaryKey(),
    provider: text('provider', { enum: PERSON_PROVIDERS }).notNull(),
    account: text('account').notNull(),
    label: text('label').notNull(),
    role: text('role', { enum: PERSON_ROLES }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('panel_person_account').on(t.provider, t.account)],
)

/**
 * Every change to the list of people (#1192), written in the same transaction as the change: who made it (`actor`)
 * and when. `person_id` is not a reference, so the row of a removed person keeps its history.
 */
export const panelPersonChange = pgTable(
  'panel_person_change',
  {
    id: serial('id').primaryKey(),
    personId: integer('person_id').notNull(),
    action: text('action', { enum: ['add', 'change', 'remove'] }).notNull(),
    provider: text('provider', { enum: PERSON_PROVIDERS }).notNull(),
    account: text('account').notNull(),
    roleBefore: text('role_before', { enum: PERSON_ROLES }),
    roleAfter: text('role_after', { enum: PERSON_ROLES }),
    actor: text('actor').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('panel_person_change_person').on(t.personId, t.id)],
)

/**
 * A request a person created from the business board (#1193), and who asked. `submission_id` is the form's own id,
 * claimed (`claimed_at`) before the App opens the issue, so a retried or doubled submission never opens a second one.
 * The issue's number is written once GitHub answers; when that answer was lost, the claim is settled from GitHub: an
 * open issue the App itself opened with the submission's marker in its body (`settleClaim`). Keyed by repository and
 * issue number, not by task, so it holds whichever of the issue's creation and its delivery comes first.
 */
export const businessRequest = pgTable(
  'business_request',
  {
    planId: integer('plan_id').references(() => plan.id),
    id: serial('id').primaryKey(),
    submissionId: text('submission_id').notNull(),
    repository: text('repository').notNull(),
    /** Null while the issue is being opened, or when what GitHub answered was lost. */
    issueNumber: integer('issue_number'),
    /** The person who created it (`panel_person.id`), null when the owner did. Not a reference: a removed person's request stays. */
    personId: integer('person_id'),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    /** What the submission asks (`requestDigest`): a retry of the same submission must ask the same. */
    digest: text('digest').notNull(),
    url: text('url'),
    /** When the issue was last asked of GitHub for this submission. */
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('business_request_plan').on(t.planId),
    uniqueIndex('business_request_submission').on(t.submissionId),
    uniqueIndex('business_request_issue').on(t.repository, t.issueNumber),
    index('business_request_person').on(t.personId, t.id),
  ],
)

/**
 * An answer typed on the business board (#1193). The answer itself is the question's, stored by `takeBoardAnswer`
 * in the same transaction as this row; this row records who gave it and the comment that tells the issue, null until
 * GitHub confirmed it.
 */
export const requestAnswer = pgTable(
  'request_answer',
  {
    id: serial('id').primaryKey(),
    questionId: integer('question_id')
      .notNull()
      .references(() => question.id),
    commentId: text('comment_id'),
    /** When a pass started to post the comment: one pass at a time posts it (`publishAnswer`). */
    postingAt: timestamp('posting_at', { withTimezone: true }),
    /** When the first pass asked GitHub for the comment: a comment it may have made is looked for from there. */
    firstPostingAt: timestamp('first_posting_at', { withTimezone: true }),
    actor: text('actor').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('request_answer_question').on(t.questionId)],
)

/**
 * The priority a request's issue had after a PM changed it from the board (#1193): read again from GitHub after the
 * change, so a change that failed halfway records what the labels say now. Null when no label gives one.
 */
export const requestPriority = pgTable(
  'request_priority',
  {
    id: serial('id').primaryKey(),
    repository: text('repository').notNull(),
    issueNumber: integer('issue_number').notNull(),
    priority: integer('priority'),
    actor: text('actor').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('request_priority_issue').on(t.repository, t.issueNumber)],
)

/**
 * One decision of the `self-deploy` cron about a release of the factory's own repository (#1188), and what became
 * of it: a deploy that ran, or why one did not. A deploy's transient unit writes its result to a file outside the
 * database, since a rollback may restore a backup taken before this row changed; the next pass reads it here.
 */
export const selfDeployAttempt = pgTable(
  'self_deploy_attempt',
  {
    id: serial('id').primaryKey(),
    tag: text('tag').notNull(),
    mode: text('mode', { enum: ['trial', 'auto'] }).notNull(),
    outcome: text('outcome', { enum: ATTEMPT_OUTCOMES }).notNull(),
    reason: text('reason').notNull(),
    /** The commit production served when the decision was made, null when it did not say. */
    commitBefore: text('commit_before'),
    /** The commit the tag points at. */
    commitTarget: text('commit_target').notNull(),
    /** The commit production served once the deploy ended, as its result says. */
    commitAfter: text('commit_after'),
    /** The deploy ran a migration, so a rollback restored the backup. */
    migrated: boolean('migrated'),
    /** The dump `pnpm backup` made before the migrations. */
    backup: text('backup'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    index('self_deploy_attempt_tag').on(t.tag, t.id),
    uniqueIndex('self_deploy_attempt_one_deploying')
      .on(t.outcome)
      .where(sql`${t.outcome} = 'deploying'`),
  ],
)

/** Live reviews in submission order. A note without a request is a durable, unconfirmed GitHub write. */
export const businessReview = pgTable(
  'business_review',
  {
    /** Null for individual decisions, including those made before plans joined Requests. */
    planId: integer('plan_id').references(() => plan.id),
    id: serial('id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade' }),
    actor: text('actor').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    /** Null for acceptance. Retries always use the original submission. */
    note: text('note'),
    title: text('title'),
    submissionId: text('submission_id'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** Null after a decision. Preparing precedes the first POST. Retrying prepares
     * another attempt after a lost answer. Only posting authorizes a GitHub write. */
    writePhase: text('write_phase', { enum: ['preparing', 'retrying', 'posting', 'unconfirmed'] }),
    requestId: integer('request_id').references(() => businessRequest.id),
  },
  (t) => [
    index('business_review_task').on(t.taskId, t.id),
    uniqueIndex('business_review_submission').on(t.submissionId),
    uniqueIndex('business_review_request').on(t.requestId),
  ],
)

/** Each revision preserves a complete snapshot of one section, even after restoring an older value. */
export const configurationRevision = pgTable(
  'configuration_revision',
  {
    id: serial('id').primaryKey(),
    repositoryId: integer('repository_id')
      .notNull()
      .references(() => repository.id, { onDelete: 'cascade' }),
    section: text('section').$type<'instructions' | 'triggers' | 'skills' | 'overlay'>().notNull(),
    value: jsonb('value')
      .$type<
        | import('../../shared/repository-configuration').Revision['value']
        | import('../../shared/skills').SkillConfig
        | import('../../shared/overlay').Overlay
      >()
      .notNull(),
    state: text('state')
      .$type<import('../../shared/repository-configuration').Revision['state']>()
      .notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    fingerprint: text('fingerprint'),
  },
  (t) => [
    index('configuration_history').on(t.repositoryId, t.section, t.id),
    uniqueIndex('configuration_active')
      .on(t.repositoryId, t.section)
      .where(sql`${t.state} = 'active'`),
  ],
)

/**
 * One change to a repository's overlay (#1729): who proposed it, what it changes, why, the tasks and findings that led
 * to it, its mode and its state. A change that may never be adjusted (a check, a fix, a gate, a review, egress) is kept
 * as `refused` with its reason; applying one writes the overlay revision in the same transaction as `applied`.
 */
export const overlayAdjustment = pgTable(
  'overlay_adjustment',
  {
    id: serial('id').primaryKey(),
    repositoryId: integer('repository_id')
      .notNull()
      .references(() => repository.id, { onDelete: 'cascade' }),
    proposedBy: jsonb('proposed_by')
      .$type<import('../../shared/overlay').AdjustmentProposer>()
      .notNull(),
    change: jsonb('change').$type<import('../../shared/overlay').OverlayChange>().notNull(),
    reason: text('reason').notNull(),
    evidence: jsonb('evidence')
      .$type<import('../../shared/overlay').AdjustmentEvidence>()
      .notNull(),
    mode: text('mode', { enum: ['trial', 'auto'] }).notNull(),
    state: text('state', { enum: ['proposed', 'applied', 'kept', 'undone', 'refused'] }).notNull(),
    /** Why a refused adjustment was refused: the rule, and the sentence that names what it touched. */
    refusal: text('refusal', { enum: ['check', 'fix', 'gate', 'review', 'egress'] }),
    refusalDetail: text('refusal_detail'),
    /** The overlay revision applying it wrote. */
    revisionId: integer('revision_id').references(() => configurationRevision.id, {
      onDelete: 'set null',
    }),
    /** When it was applied: its window of tasks starts here (#1730). */
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    /** Why it was kept or undone, or why the last measure did not decide (#1730). */
    measureReason: text('measure_reason'),
    /** What the last measure read: each indicator before and after, and the ones that got worse. */
    measure: jsonb('measure').$type<import('../../shared/overlay').AdjustmentMeasure>(),
    measuredAt: timestamp('measured_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('overlay_adjustment_repository').on(t.repositoryId, t.id)],
)

/**
 * An outcome of a task sent to Looptrace on one of its passes (#1663): the row is the claim that sends it once per
 * pass and outcome, whatever number of sweeps see it. Written only when the trace endpoint is set.
 */
export const traceOutcome = pgTable(
  'trace_outcome',
  {
    runId: integer('run_id')
      .notNull()
      .references(() => agentRun.id, { onDelete: 'cascade' }),
    outcome: text('outcome', { enum: OUTCOME_LABELS }).notNull(),
    /**
     * For an unscored outcome (`cancelled`, `isScored` in `trace/outcome.ts`) a placeholder 0 that no reader uses:
     * filter by `outcome` before reading it as good or bad work (#1847).
     */
    score: integer('score').notNull(),
    reason: text('reason').notNull(),
    /** When the outcome settled: the time of the span. */
    at: timestamp('at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.outcome] })],
)

/**
 * One export queued to one LoopTrace (#1748): `destination` is the host of the trace base it went to, `key` the
 * export's key (`trace-<run>`, `outcome-…`, `verdict-…`, `truth-…`). The row is what makes the owner's resend
 * (`trace/resend.ts`) skip what a destination already got, and never skip what a new one did not.
 */
export const traceSent = pgTable(
  'trace_sent',
  {
    destination: text('destination').notNull(),
    key: text('key').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.destination, t.key] })],
)

/**
 * A machine key of the panel (#1756): a name, a scope from the closed list, an expiry of at most 90 days. Only the
 * sha256 of the key is stored; its value is shown once, in the answer that created it. A revoked key keeps its row.
 */
export const machineKey = pgTable(
  'machine_key',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    scope: text('scope', { enum: MACHINE_KEY_SCOPES }).notNull(),
    hash: text('hash').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: text('revoked_by'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('machine_key_hash').on(t.hash)],
)
