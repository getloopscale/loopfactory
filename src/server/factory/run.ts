import { activeSkills, emptyConfig, origins, selectSkills } from './skill-catalog'
import { resetSkills } from './skill-install'
import { checkoutSkills } from './skill-source'
import type { SkillBundle, SkillConfig } from '../../shared/skills'
import type { Instructions } from '../../shared/repository-configuration'
import { withInstructions, activeConfiguration } from './role-instructions'
import { overlaidInstructions, overlaidSkills } from './overlay'
import { ReviewHistory } from './review-disagreement'
import { itemRef } from './item-ref'
import { randomUUID } from 'node:crypto'

import { type SandboxBackend } from 'loopzero-agents/sandbox'
import { and, asc, desc, eq, gt, inArray, notLike } from 'drizzle-orm'

import {
  agentSession,
  changePlan,
  evidence,
  question as questionTable,
  review as reviewTable,
  stageEvent,
  task,
  testProof,
} from '../db/schema'
import { fetchIssue, issueLabels, type Issue } from '../github/issues'
import { NEEDS_A_PERSON, pullRequestMismatch, type GithubApi } from '../github/pulls'
import { holdPullRequest, pullRequestNumber } from './pull-request-hold'
import { KnowledgeFeed } from '../knowledge/feed'
import { mergerPrompt } from '../agents/prompts/merger'
import { parseGaps, parseLearned, SANDBOX_KNOWLEDGE_DIR, withoutLearned } from '../knowledge/format'

import { cloneRepository } from './clone'
import { passCostOf } from './session-cost'
import {
  CONFLICT_NOTE_OPENING,
  conflictingFiles,
  heldByBase,
  mergeIntegration,
  rebaseIntegration,
  rebaseProblems,
  resolutionProblems,
  withConflictFiles,
  type RebaseResolver,
} from './merge-base'
import { rewriteAuthors } from './commit-author'
import { artifactsAt, storeEvidence } from './artifacts'
import { evidenceOfNote } from './ci-wait'
import { BaseProbe, sameChecks } from './base-checks'
import {
  addsProofFinding,
  checksForHead,
  alongside,
  proveTests,
  provedOnce,
  testProofModeFromEnv,
  type ProofMethod,
  type TestProof,
} from './test-proof'
import { ensureBranches, integrationBranch } from './branches'
import { prepareDeclaredPackageManager } from './package-manager'
import { uploadChangesetCheck } from './changeset-check'
import { withChangesetCheck } from './changesets'
import {
  freshGithubCredential,
  githubEgress,
  githubGate,
  renewGithubCredential,
  withoutGithubCredential,
  type GithubGate,
  type GithubStep,
} from './credential-renewal'
import { downloadPrivateGoModules, type ReadTokenStep } from './go-modules'
import { deliverPreRelease, describeDelivery, type Handed } from './integration'
import { closeKeptMerge, deliveredAsPullRequest, heldByBaseDone } from './await-ci'
import type { ChangeFacts, ChangeSize } from './change-size'
import { enterMerge, type MergeDetail } from './merge-task'
import { assessmentFor, assessRisk } from './risk'
import type { RiskAssessment } from '../../shared/panel'
import { queueEvaluation } from '../evals/evaluate-change'
import { heldForEvaluation, heldForReview } from '../evals/cases'
import {
  DEFAULT_CHECKS,
  failingChecks,
  gate,
  runChecks,
  failedInstall,
  installDetail,
  prepareInstall,
  type CheckResult,
  type CheckSpec,
  type PreparedInstall,
  type Verdict,
} from './evidence'
import { FIX_COMMIT_MESSAGE, fixDetail, runFixes, type FixedRound } from './fixes'
import { openAmong } from './blocker-check'
import { errorMessage } from './error-message'
import { BlockedByOpenIssues, blockersNamed, unavailableNamed } from './blockers'
import { BLOCKED_NO_CHANGE, HELD_FOR_A_PERSON, NO_CHANGE, NO_PULL_REQUEST } from './failure-reasons'
import {
  diffFacts,
  fetchIntegration,
  type IntegrationRemote,
  reviewBase,
  samePatch,
  securityDiff,
  securityFloor,
  securitySurfacesOf,
} from './diff-facts'
import { guardWaivers } from './guard-waivers'
import { acceptanceWaivers } from './acceptance-waivers'
import {
  skippedBecause,
  decideSecurity,
  findingKey,
  parseSecurityVerdict,
  securityPrompt,
} from './security-review'
import {
  LENSES,
  LENS_PREFIX,
  decideLens,
  documentPaths,
  lensModeFromEnv,
  lensReviewer,
  noteFindings,
  parseLensVerdict,
} from './lens-review'
import {
  changePlanPrompt,
  givenPlanPrompt,
  implementPlanPrompt,
  parseNewChangePlan,
  planAgainPrompt,
  renderChangePlan,
  withWaivers,
  type ChangePlan,
} from './change-plan'
import { restoreSession, saveSession, SESSION_ROLES, type SessionRole } from './agent-session'
import type { ScriptChange } from './guards'
import {
  answerOf,
  buildPrompt,
  OWNER_CHANGE_RULE,
  type Clarification,
  type CodingHarness,
  type HarnessResult,
  providerRefusal,
} from './harness'
import {
  blockingCount,
  notResolvedPrompt,
  OUTSIDE_THE_PLAN,
  parseVerdict,
  resolvedPrompt,
  reviewAllowsRework,
  resolutionReviewPrompt,
  requireTestRun,
  reviewPrompt,
  reworkPrompt,
  roundsNote,
  withAcceptance,
  type EarlierReview,
  type Finding,
  type ReviewVerdict,
} from './review'
import {
  COMMIT_MESSAGE,
  GITCONFIG,
  INSTANCE,
  checkSummary,
  feedbackSource,
  ownerRequest,
  gitConfig,
  githubUrl,
  mergeEgress,
  networkGit,
  must,
  MAX_CHECK_REWORKS,
  oneLine,
  squashTitle,
  itemIdentifier,
  itemLink,
  pullRequestBody,
  minimalPullRequestBody,
  type PullRequestBodyInput,
  reviewRecord,
  pushWithRetry,
  resolvedComment,
  Asked,
  BaseRed,
  QuotaStop,
  quotaDetail,
  StageFailure,
  OutOfSandboxTime,
  type Continuation,
  type StoredCheck,
  artifactLinks,
  guidePrompt,
  handoffComment,
} from './run-support'
import {
  fitToSession,
  planAgentPass,
  planStep,
  NoTimeForStep,
  DEFAULT_CHECK_MS,
  DEFAULT_REVIEW_MS,
  NoTimeForAgent,
} from './agent-time'
import type { RepoConfig } from './repo-config'
import { labelsWithRepoChoice } from './repo-config'
import { availableReviewer, quotaSkip, type ReviewerCandidate } from './harness-registry'
import { reviewerQuotas } from './reviewer-quota'
import {
  NEEDS_APPROVAL,
  type HandoffCause,
  type Parked,
  type RunResult,
  type RunTaskDeps,
} from './run-types'
import {
  assertIsolated,
  createIsolatedSandbox,
  imageEgress,
  missingSnapshot,
  restoreIsolatedSandbox,
  type IsolatedSandbox,
  type EgressRule,
  type SandboxSpec,
} from './sandbox'
import { Preparation } from './sandbox-prepared'
import {
  addToolGuardCounts,
  enterRunStage,
  notePushed,
  refuseUnlessRunMayRecord,
  TaskCancelled,
} from './stages'
import { guardOutage } from '../agents/hooks/tool-guard'
import { trustGuardUrl } from '../trust/contract'
import { recordPass } from '../trace/record'
import { reportEnforcement, type EnforcementEvent } from '../trust/enforcement'
import { Transcript } from './transcript-store'
import { answerPrompt, parseQuestion, questionComment } from './waiting'
import { endLive, liveFor, type PassCall } from './live-conversation'

/** Where a run is, kept outside it so a failure before the run exists is still reported at a stage. */
export type RunState = { current: string; sandbox: IsolatedSandbox | undefined }

export type RunContext = {
  deps: RunTaskDeps
  taskId: number
  row: typeof task.$inferSelect
  issue: Issue
  /** What the owner set for this repository. */
  repo: RepoConfig
  token: string
  api: GithubApi
  branch: string
  state: RunState
  signal?: AbortSignal
  resuming?: Parked
  continuation?: Continuation
  /**
   * What was asked of a run that could not continue: the task's branch is not on GitHub, so the run starts
   * from the integration branch as a first run does, keeping the request for the builder and reviewer.
   */
  startingOver?: Continuation
  /** The builder starts with readiness answers. Security also needs answers given during the build. */
  clarifications?: (Clarification & { origin: 'readiness' | 'agent'; questionId?: number })[]
  /** Times the steps of `Run.open` for the `sandbox_prepared` log line; untimed when absent. */
  preparation?: Preparation
  /**
   * False when the run's agents get no knowledge base: a stranger wrote the issue of a public repository (#843,
   * `publicUntrusted`). No feed is opened, at the start or at a renewal, and a restored disk loses its copy.
   */
  knowledge?: boolean
}

type Timeouts = NonNullable<RunTaskDeps['timeouts']>
/**
 * The sandbox stops a run after `sandboxMs`. A run is a builder (up to `agentMs`, cut by `agentTimeLeft` so the
 * checks and a review still fit), the checks, a review, and
 * at times a rework and the checks again. In a repository whose checks take twenty minutes on a busy machine
 * that is more than 50 minutes, and 8 runs were cut at 50 on 2026-11-11 (getloopscale/loopfactory#4). The
 * GitHub token is renewed while the run works (`renewGithubCredential`), so the limit is set by what a run
 * needs, not by the hour a token lasts. A first build that adds a package needs more than 25 minutes, and four
 * were cut at 25 on 2026-11-11 (getloopscale/loopfactory#23), so a pass may take 45.
 */

/** Why approved work is handed to a person instead of integrated, said on the issue and the task. */
type Held = {
  trial?: boolean
  /** The agent configuration a trial evaluation measures (#1949). */
  configuration?: string[]
  headline: string
  reason: string
  cause: HandoffCause
}

const reviewDisagreement = (reason: string): Held => ({
  headline: 'The code and security reviewers disagree',
  reason,
  cause: 'review_disagreement',
})

/** The security review sent the work back and the builder pushed this commit: the loop checks and reviews it again. */
type Reworked = { reworked: string }

/**
 * What bringing a commit of the integration branch into the work left: the pushed commit, nothing to bring, or work
 * that commit already holds, with nothing pushed (#1804).
 */
type IntegratedHead = { sha: string; resolved: boolean } | { upToDate: true } | { heldBy: string }

/** A commit of the run that passed the checks and was reviewed without an approval, with that review. */
type Reviewed = {
  sha: string
  attempt: number
  here: StoredCheck[]
  outcome: ReviewVerdict
  counts: number[]
}

/**
 * The hold of approved work that changes the agents' configuration or the quality gates (#139), or nothing.
 * The first waits for an evaluation; the second for the owner's reading, since no evaluation measures a gate.
 */
export function heldFor(evaluated: string[], reviewed: string[]): Held | undefined {
  const steps = [
    evaluated.length > 0 &&
      `run \`pnpm evals:check\` against the recorded baseline for the agent configuration (${evaluated.join(', ')})`,
    reviewed.length > 0 &&
      `read the change to the quality gates (${reviewed.join(', ')}), which no evaluation measures`,
  ].filter((step): step is string => typeof step === 'string')
  if (steps.length === 0) return undefined
  return {
    headline: 'The reviewer approved this, and it waits for a person',
    reason: `${HELD_FOR_A_PERSON}: ${steps.join(', and ')}; then merge the pull request yourself, and the factory takes it to the release`,
    cause: 'agent_configuration',
  }
}

/** The stages that end a run; a task goes through them again when a person sends it back. */
const ENDING_STAGES = ['done', 'released', 'handoff', 'failed', 'cancelled'] as const

/**
 * What a `done` event delivered when it finished `headSha` at a pull request left open and ready for its repository
 * to merge (#1550), for an unchanged send-back to give back (#1627); nothing for another commit, another delivery,
 * or a pull request that was refused and so waited for nobody.
 */
export function finishedDelivery(
  detail: unknown,
  headSha: string,
): { delivery: 'pull_request'; change?: unknown; risk?: unknown } | undefined {
  if (!deliveredAsPullRequest(detail)) return undefined
  const done = detail as Record<string, unknown>
  if (done.sha !== headSha || done.integrationError) return undefined
  return {
    delivery: 'pull_request',
    ...(done.change ? { change: done.change } : {}),
    ...(done.risk ? { risk: done.risk } : {}),
  }
}

export const DEFAULT_TIMEOUTS: Timeouts = { sandboxMs: 90 * 60_000, agentMs: 45 * 60_000 }

/** The longest the planning turn may take: it reads and writes a plan, it does not build or test. */
export const PLAN_MS = 15 * 60_000

async function selectReviewer(
  deps: RunTaskDeps,
  candidates: ReviewerCandidate[],
  builder: CodingHarness,
  /** The agents this run already saw refused for quota, which no earlier stop has recorded yet. */
  exhausted: ReadonlyMap<string, string> = new Map(),
) {
  const quotas = await reviewerQuotas(
    deps.db,
    candidates.map((agent) => agent.name),
  )
  return availableReviewer(candidates, builder, new Map([...quotas, ...exhausted]))
}

/** When an agent's quota comes back, as the instant if it can be read, else in the agent's own words. */
function quotaReset(stop: QuotaStop): string {
  return quotaDetail(stop, new Date()).resumesAt ?? stop.resetsAt ?? 'an unknown time'
}

/** The result of running the checks on a commit: what ran, what it adds up to, and what to show. */
type Checked = { results: CheckResult[]; here: StoredCheck[]; verdict: Verdict }

/** Agent credentials change through the same queue as GitHub renewals. */
const refreshers = new WeakMap<
  EgressRule[],
  { replace(rule: EgressRule): Promise<void>; extend(rules: EgressRule[]): Promise<void> }
>()

/** Per run, keyed by its egress rules: attaches the GitHub credential only around the factory's own git steps. */
const gates = new WeakMap<EgressRule[], GithubGate>()

/** The run's gate over its GitHub credential; a sandbox the run did not wrap has none, and its git never gets one. */
function gateOf(egress: EgressRule[]): GithubGate {
  const gate = gates.get(egress)
  if (!gate) throw new Error('this sandbox has no gate over its GitHub credential')
  return gate
}

/**
 * The spec a sandbox is created or restored with: the run's rules with no GitHub credential, which the factory's
 * own git steps attach for as long as they take (`GithubGate`).
 */
const withoutCredential = (spec: SandboxSpec): SandboxSpec => ({
  ...spec,
  egress: withoutGithubCredential(spec.egress),
})

/**
 * One run of a task, from the sandbox to the approval. It holds what changes as the run goes
 * (what it has cost, what the agent last said, the agent's session) and has a method for each step, so
 * no step has to be read inside another. `openRun` builds it, `start` does the first pass, and `loop`
 * checks, reviews and reworks until the work is approved or handed over.
 */
export class Run {
  cost: number
  summary = ''
  /** What the builder said to the findings of the last review, kept while checks rework the same commit. */
  reviewAnswer: string | undefined
  /** Where the last review measured the change from (`reviewBase`): a review rework reads the whole change from there. */
  private reviewedFrom: string | undefined
  sessionId: string | undefined
  /** The knowledge base in the sandbox, kept current while the run goes; the same for every agent. */
  feed?: KnowledgeFeed
  /**
   * What the run expects `factory/<issue>` to hold on GitHub: the commit there when the run started (empty
   * when there was none), then each commit the run pushed. A push replaces exactly that and nothing else.
   */
  remoteHead = ''
  /** The clone holds `.changeset/config.json`: the repository publishes with changesets. */
  usesChangesets = false
  /** What the builder meant to change, written before it changed anything; the reviewer measures the diff by it. */
  plan: ChangePlan | undefined
  /** This run wrote the plan, so the first build pass continues the planning session. */
  private planned: { discarded: boolean } | undefined
  /** Every path the change under review touches, as the last review read it. */
  private touched: string[] = []
  /** The scripts a gate or the install can run that the reviewed change edits, by manifest (#831). */
  private gateScripts: ScriptChange[] = []
  /** The size of the change at the commit last reviewed (#474), kept for the pull request and the delivery. */
  private changeFacts: ChangeFacts | undefined
  /** The risk of the change on the reviewed commit (#470): recorded and shown, and nothing acts on it. */
  private risk: RiskAssessment | undefined
  private readonly risks = new Map<string, RiskAssessment>()
  /** Whether the checks the run failed fail on the base too, asking each check at most once (#219). */
  private readonly baseProbe = new BaseProbe()
  /** What the tests of each head proved (#550), so a second review of the head does not run the step again. */
  private readonly proofs = new Map<string, TestProof>()
  /** The last review of this run that asked for changes: the next round starts from its findings. */
  private earlier: EarlierReview | undefined
  /** What the agents of this task do, written while they work. Opened by the first agent run. */
  private transcript: Transcript | undefined

  /** When the current sandbox started; a renewed session starts its provider's clock again. */
  private sessionStartedAt: number

  /** The agent that writes the change plan: the builder, unless the owner chose another for the role. */
  private planner: CodingHarness | undefined
  /** Nobody chose that planner: a quota that runs out hands the plan to the builder (#1584). */
  private automaticPlanner = false
  /** Why the builder plans instead of the default planner, for the plan stage. */
  private plannerReason: string | undefined
  /** The automatic reviewers this run saw refused for quota, and when each comes back. */
  private readonly exhausted = new Map<string, string>()
  /** The security reviewer, when the deployment has one (`deps.security`); `securityRequired` says it must. */
  private security: CodingHarness | undefined
  private securityRequired = false
  /** The blocking findings the security review already named, and how often it sent the work back. */
  private readonly securitySeen = new Set<string>()
  private securityReworks = 0
  private securityEarlier: Finding[] = []
  private securityIssues?: Issue[] | null
  private readonly codeHistory = new ReviewHistory('code')
  private readonly securityHistory = new ReviewHistory('security')
  /** The lenses' send-backs so far, what they found before, and the blocking findings left for the pull request (#548). */
  private lensReworks = 0
  /** Reworks for failing checks so far: their own budget, never the review's rounds (#347). */
  private checkReworks = 0
  private lensEarlier: Finding[] = []
  private lensNotes: Finding[] = []

  /** The merge commit the merge agent resolved: the review reads only that resolution (#227). */
  private resolvedMerge: string | undefined
  /** The integration heads this run merged into the work: their commits are never given the commit author. */
  private mergedHeads: string[] = []
  /** The head of the integration branch `mergedBeforeIntegration` fetched, which approved work is compared with. */
  private integrationHead: string | undefined
  /**
   * The paths that resolution decided (#867): the conflicted files, whichever side it kept, and every file it left
   * unlike both parents. The hold is asked again over them, since a diff from the integration branch omits a file
   * resolved to the integration branch's version.
   */
  private resolutionPaths: string[] = []

  /** The agent that resolves a conflict of merging the integration branch into approved work: the builder's unless chosen. */
  private merger: CodingHarness | undefined

  /** The agent that runs the lenses: the reviewer's unless the owner chose another (#701). */
  private lens: CodingHarness | undefined
  private prepared = new Set<string>()

  /** The plan another agent wrote, which the builder's first pass is given as text. */
  private plannedBy: string | undefined

  private requestedChange?: string
  private instructions: Instructions = {}
  // Freeze the checkout before the first agent can change what later roles are offered.
  private checkoutSkills: SkillBundle[] = []
  private constructor(
    private readonly c: RunContext,
    private readonly builder: CodingHarness,
    private reviewer: CodingHarness,
    private readonly candidates: ReviewerCandidate[],
    private sandbox: IsolatedSandbox,
    private readonly spec: SandboxSpec,
    private readonly repoDir: string,
    private readonly baseSha: string,
    /** When the first sandbox started, which is when the run's time began to run out. */
    private readonly startedAt: number,
    private readonly restored: boolean,
  ) {
    this.sessionStartedAt = startedAt
    this.cost = c.resuming?.costUsd ?? 0
    this.sessionId = restored ? c.resuming?.sessionId : undefined
    this.requestedChange = ownerRequest(c.continuation ?? c.startingOver)
  }

  /** The plan as markdown, for the pull request; nothing when the task has none. */
  private get renderedPlan(): string | undefined {
    return this.plan ? renderChangePlan(this.plan) : undefined
  }
  private get backend(): SandboxBackend {
    return this.sandbox.backend
  }
  private get git() {
    // The repository's own hooks (a pre-commit scanner, say) are for people working by hand: they may need
    // tools this sandbox does not have, and they are not this factory's gate, which is the checks and the
    // review. `-c` outranks the repository's own `core.hooksPath`.
    return `GIT_CONFIG_GLOBAL=${GITCONFIG} git -c core.hooksPath=/dev/null -C ${this.repoDir}`
  }
  /**
   * Writes the factory's commit identity into the sandbox: the App, and the repository's commit author when it
   * has one (#1551). Written again before each of the factory's own commits, since an agent pass may have
   * changed the file in between.
   */
  private async writeIdentity(): Promise<void> {
    await this.backend.uploadFile(
      GITCONFIG,
      gitConfig(this.c.deps.author, this.c.repo.commitAuthor),
    )
  }
  private get timeouts(): Timeouts {
    return fitToSession(this.c.deps.timeouts ?? DEFAULT_TIMEOUTS, this.c.deps.sandbox.maxSessionMs)
  }
  /**
   * How long the next agent pass may take. When the provider's session has no room for it but the run does,
   * the disk moves to a new session first. Throws when the run has too little time left for a pass.
   */
  private async agentTimeout(): Promise<number> {
    const plan = this.planPass()
    if (plan.kind === 'pass') return plan.timeoutMs
    await this.renewSession()
    const renewed = this.planPass()
    if (renewed.kind === 'pass') return renewed.timeoutMs
    throw new StageFailure('a new sandbox session still had no room for an agent pass')
  }
  private planPass() {
    const { limits, clock, session } = this.clocks()
    try {
      return planAgentPass(limits, clock, session)
    } catch (error) {
      if (error instanceof NoTimeForAgent) throw new OutOfSandboxTime(error.message)
      throw error
    }
  }
  /** The run's limits and its two clocks: since the first sandbox started, and since the current session did. */
  private clocks() {
    const { deps } = this.c
    const now = Date.now()
    const cap = deps.sandbox.maxSessionMs
    return {
      limits: deps.timeouts ?? DEFAULT_TIMEOUTS,
      clock: { runElapsedMs: now - this.startedAt, sessionElapsedMs: now - this.sessionStartedAt },
      session:
        cap === undefined
          ? undefined
          : { maxSessionMs: cap, renewable: !!this.sandbox.snapshot && !!deps.sandbox.restore },
    }
  }
  /**
   * Asked before a step that may take `neededMs` (the checks, a review, a lens): the same clocks as an agent
   * pass. A session too far gone moves to a new one first; with less than that left it throws before the step,
   * so the run ends as out of time and never with whatever the provider says of a sandbox it stopped (#873).
   * A lens is advisory and catches it: it is recorded as a lens that could not run, and the run goes on.
   */
  private async roomFor(step: string, neededMs: number): Promise<void> {
    if (this.planStep(step, neededMs) === 'start') return
    await this.renewSession()
    this.planStep(step, neededMs)
  }
  private planStep(step: string, neededMs: number) {
    const { limits, clock, session } = this.clocks()
    try {
      return planStep(step, neededMs, limits, clock, session)
    } catch (error) {
      if (error instanceof NoTimeForStep) throw new OutOfSandboxTime(error.message)
      throw error
    }
  }
  private get checkMs(): number {
    return this.timeouts.checkMs ?? DEFAULT_CHECK_MS
  }
  private get reviewMs(): number {
    return this.timeouts.reviewMs ?? DEFAULT_REVIEW_MS
  }

  /**
   * Moves the run to a new sandbox session: the disk goes to a snapshot (which stops the sandbox), comes back
   * in a new sandbox under the same egress policy, and the snapshot is deleted. The checkout, the agent's
   * session files and the knowledge base come with the disk, so the next pass continues where it was.
   */
  private async renewSession(): Promise<void> {
    const { deps, taskId, state } = this.c
    const minutes = Math.floor((Date.now() - this.sessionStartedAt) / 60_000)
    state.current = 'sandbox'
    // The same rules, with the token the run holds now rather than the one it started with.
    // In place, so the renewal of the new session and a later refusal both work on these rules.
    this.spec.egress.forEach((rule, i) => {
      if (rule.domain === 'github.com') this.spec.egress[i] = githubEgress(this.c.token)
    })
    const spec = this.spec
    this.feed?.stop()
    const snapshotId = await this.sandbox.snapshot!()
    let restored: IsolatedSandbox
    try {
      restored = await restoreIsolatedSandbox(deps.sandbox, snapshotId, withoutCredential(spec), {
        limitMs: Infinity,
        signal: this.c.signal,
      })
    } catch (error) {
      await deps.sandbox.deleteSnapshot?.(snapshotId).catch(() => {})
      throw error
    }
    this.sessionStartedAt = Date.now()
    // Owned by the run before the credentials, so a mint that throws leaves it for the job to stop.
    state.sandbox = restored
    let sandbox: IsolatedSandbox
    try {
      sandbox = await Run.withFreshCredentials(this.c, restored, this.spec.egress)
    } finally {
      // The snapshot did its job; keeping it only costs storage.
      await deps.sandbox.deleteSnapshot?.(snapshotId).catch(() => {})
    }
    state.sandbox = sandbox
    if (this.c.knowledge === false) {
      this.feed = undefined
      this.sandbox = sandbox
    } else {
      this.feed = await KnowledgeFeed.open(deps.knowledge, sandbox.backend, this.c.row.repository, {
        taskId,
      })
      this.sandbox = this.feed.attachTo(sandbox)
    }
    state.sandbox = this.sandbox
    await enterRunStage(deps.db, taskId, 'sandbox', {
      provider: deps.sandbox.name,
      renewed: true,
      sessionMinutes: minutes,
    })
  }

  /**
   * The sandbox with its GitHub token renewed while the run works, since a run may outlast a token. Every
   * change of the firewall goes through one queue and is built from `egress` as it is when it is sent, so a
   * GitHub renewal never puts back an old Codex token and a Codex renewal never puts back an old GitHub one.
   */
  /** Where the run's GitHub tokens come from, and where a new one goes. */
  private static githubRenewal(c: RunContext) {
    return {
      mint: async () => (await c.deps.github.installationToken(c.row.repository)).token,
      onToken: (token: string) => {
        c.token = token
      },
    }
  }

  /**
   * The sandbox with its credentials renewed while the run works, and a GitHub token minted now: the wait for the
   * sandbox has no limit, so the token it was created with may be about to end (getloopscale/loopfactory#424).
   */
  private static async withFreshCredentials(
    c: RunContext,
    started: IsolatedSandbox,
    egress: SandboxSpec['egress'],
  ): Promise<IsolatedSandbox> {
    const sandbox = Run.withCredentials(c, started, egress)
    await freshGithubCredential(sandbox, egress, Run.githubRenewal(c))
    return sandbox
  }

  private static withCredentials(
    c: RunContext,
    started: IsolatedSandbox,
    egress: SandboxSpec['egress'],
  ): IsolatedSandbox {
    let queue: Promise<unknown> = Promise.resolve()
    const serial = <T>(step: () => Promise<T>): Promise<T> => {
      const done = queue.then(step)
      queue = done.catch(() => {})
      return done
    }
    const put = (rule: EgressRule) => {
      const i = egress.findIndex((known) => known.domain === rule.domain)
      if (i >= 0) egress[i] = rule
    }
    const update = started.updateEgress?.bind(started)
    // Every change is sent as what the gate lets the firewall hold, so a renewal or a Codex login that lands
    // during an agent pass never puts the GitHub credential back.
    const gate = githubGate(egress, (rules) => serial(() => update!(rules())))
    const serialized: IsolatedSandbox = update
      ? {
          ...started,
          updateEgress: (rules) =>
            serial(async () => {
              const github = rules.find((rule) => rule.domain === 'github.com')
              if (github) put(github)
              await update(gate.inForce())
            }),
        }
      : started
    if (update) {
      gates.set(egress, gate)
      refreshers.set(egress, {
        replace: (rule) =>
          serial(async () => {
            put(rule)
            await update(gate.inForce())
          }),
        extend: (rules) =>
          serial(async () => {
            const merged = mergeEgress([egress, rules])
            egress.splice(0, egress.length, ...merged)
            await update(gate.inForce())
          }),
      })
    }
    return renewGithubCredential(serialized, egress, {
      ...Run.githubRenewal(c),
      onFailure: (error) =>
        console.warn(
          JSON.stringify({
            event: 'credential_renewal_failed',
            taskId: c.taskId,
            repository: c.row.repository,
            error: String(error),
          }),
        ),
    })
  }
  private get title() {
    return squashTitle(this.c.issue.title, this.c.row.issueNumber, itemIdentifier(this.c.row))
  }
  private get fixes(): string[] {
    return this.c.repo.fixes ?? []
  }
  /** The fix commit pushed for an agent that changed nothing: the work is that commit. */
  private pushedFix: string | undefined
  /** The last commit the fixes ran on or made, so they never run twice on the same commit. */
  private fixedHead: string | undefined
  private headChecks?: CheckSpec[]

  private get checks() {
    return this.headChecks ?? this.configuredChecks
  }

  private get configuredChecks() {
    return withChangesetCheck(
      this.c.repo.checks ?? this.c.deps.checks ?? DEFAULT_CHECKS,
      this.usesChangesets,
      integrationBranch(this.c.repo),
    )
  }

  /**
   * Starts the sandbox (new, or restored from a snapshot), puts the repository on the branch, and
   * prepares the agents. The agents come from the issue's labels, and each signs its own calls: its
   * secret is read here, on the host, and becomes a firewall rule, so the sandbox never holds one.
   */
  /**
   * Creates the run's sandbox, or restores it when the run resumes. A run waits for a slot as long as it holds its
   * job (#405): only an abort ends the wait. The run's time starts when it has a sandbox, not while it waited.
   */
  static async startSandbox(c: RunContext, spec: SandboxSpec, prep: Preparation) {
    const { deps, resuming } = c
    const slot = { limitMs: Infinity, signal: c.signal }
    const bare = withoutCredential(spec)
    return prep.step('sandbox', async () => {
      if (resuming) {
        try {
          const started = await restoreIsolatedSandbox(
            deps.sandbox,
            resuming.snapshotId,
            bare,
            slot,
          )
          return { started, startedAt: Date.now(), restored: true }
        } catch (error) {
          // A snapshot can belong to a previous provider account. Keep the answer claim and run budgets.
          if (!missingSnapshot(error)) throw error
        }
      }
      const started = await createIsolatedSandbox(deps.sandbox, bare, slot)
      return { started, startedAt: Date.now(), restored: false }
    })
  }

  static async open(given: RunContext): Promise<Run> {
    const prep = given.preparation ?? new Preparation(given.taskId)
    const c = await prep.step('branches', async () => {
      const told = await Run.withoutLostBranch(given)
      // Before any sandbox exists: a repository without the integration and pre-release branches gets them.
      if (!told.resuming) {
        await ensureBranches(told.api, told.row.repository, told.token, {
          integration: integrationBranch(told.repo),
          release: told.repo.releaseBranch,
        })
      }
      return told
    })
    const { deps, issue, resuming } = c
    const labels = labelsWithRepoChoice(issue.labels ?? [], c.repo)
    const builder = typeof deps.harness === 'function' ? deps.harness(labels) : deps.harness
    const candidates = deps.automaticReviewers?.(labels, builder.name) ?? []
    const chosen = candidates.length
      ? (await selectReviewer(deps, candidates, builder)).reviewer
      : typeof deps.reviewer === 'function'
        ? deps.reviewer(labels, builder.name)
        : deps.reviewer
    const reviewer = chosen ?? builder
    const named = deps.planner?.(labels, builder.name)
    let planner = named ?? builder
    let plannerReason: string | undefined
    // A default planner whose quota is known to be out is skipped; one someone chose waits for it.
    const automaticPlanner =
      named !== undefined &&
      named.name !== builder.name &&
      (deps.automaticPlanner?.(labels) ?? false)
    if (automaticPlanner) {
      const reset = (await reviewerQuotas(deps.db, [named.name])).get(named.name)
      if (reset) {
        planner = builder
        plannerReason = quotaSkip(named.name, reset)
      }
    }
    const chosenMerger = typeof deps.merger === 'function' ? deps.merger(labels) : deps.merger
    const merger = chosenMerger ?? builder
    const security = await deps.security?.(labels)
    const lens = deps.lens?.(reviewer.name) ?? reviewer
    const agents = [
      builder,
      reviewer,
      planner,
      merger,
      lens,
      ...(security ? [security] : []),
    ].filter((agent, at, all) => all.findIndex((other) => other.name === agent.name) === at)
    const agentEgress = await prep.step('credentials', async () =>
      mergeEgress(await Promise.all(agents.map((a) => a.egress()))),
    )

    const spec: SandboxSpec = {
      timeoutMs: fitToSession(deps.timeouts ?? DEFAULT_TIMEOUTS, deps.sandbox.maxSessionMs)
        .sandboxMs,
      cacheKey: c.row.repository,
      ...(c.repo.sandboxImage ? { image: c.repo.sandboxImage } : {}),
      egress: [
        githubEgress(c.token),
        ...agentEgress,
        { domain: 'registry.npmjs.org' },
        ...imageEgress(c.repo.sandboxImage),
        ...c.repo.egress.map((domain) => ({ domain })),
      ],
    }
    // The run is named on the task before the sandbox exists, so the supervisor never sees a sandbox whose
    // run the task does not know.
    const sandboxRun = randomUUID()
    await deps.db.update(task).set({ sandboxRun }).where(eq(task.id, c.taskId))
    spec.owner = { owner: 'task', taskId: c.taskId, run: sandboxRun }
    const { started, startedAt, restored } = await Run.startSandbox(c, spec, prep)
    c.state.sandbox = started
    const sandbox = await Run.withFreshCredentials(c, started, spec.egress)
    c.state.sandbox = sandbox
    // The snapshot did its job; keeping it only costs storage.
    if (restored && resuming)
      await deps.sandbox.deleteSnapshot?.(resuming.snapshotId).catch(() => {})
    // A renewed session replaces the sandbox, so an abort stops the one the run is in when it comes.
    c.signal?.addEventListener('abort', () => void c.state.sandbox?.stop().catch(() => {}), {
      once: true,
    })

    // The clone and the fetch of the branch are the factory's own git: the credential is on only for them.
    const online: GithubStep = (step) => gateOf(spec.egress).during(step)
    const withToken: ReadTokenStep = (step, token) => gateOf(spec.egress).during(step, token)
    const { repoDir, baseSha } = await prep.step('clone', () =>
      Run.checkout(c, sandbox.backend, online, withToken, restored),
    )
    // A restored disk can still hold another role's or a formerly trusted pass's files.
    if (c.resuming) await must(sandbox.backend, resetSkills)
    await prepareDeclaredPackageManager(sandbox.backend, repoDir)
    await prep.step('harness', async () => {
      for (const agent of agents) await agent.prepare?.(sandbox.backend)
    })
    const feed = await prep.step('knowledge', () => Run.knowledgeFeed(c, sandbox.backend))
    // Stopping the sandbox stops the feed first, so no copy goes into a sandbox that is gone.
    const attached = feed ? feed.attachTo(sandbox) : sandbox
    c.state.sandbox = attached
    return prep.step('repository_facts', async () => {
      const told = await Run.withConflictFiles(c, sandbox.backend, repoDir, baseSha)
      const run = new Run(
        told,
        builder,
        reviewer,
        candidates,
        attached,
        spec,
        repoDir,
        baseSha,
        startedAt,
        restored,
      )
      run.instructions = overlaidInstructions(
        await activeConfiguration(deps.db, c.row.repository, 'instructions'),
        c.repo.overlay,
      )
      if (c.knowledge !== false) {
        run.checkoutSkills = await checkoutSkills(sandbox.backend, repoDir, c.row.repository)
      }
      run.planner = planner
      run.automaticPlanner = automaticPlanner && planner !== builder
      run.plannerReason = plannerReason
      run.security = security
      run.securityRequired = deps.security !== undefined
      run.merger = merger
      run.lens = lens
      run.prepared = new Set(agents.map((agent) => agent.name))
      run.feed = feed
      run.preparation = prep
      run.remoteHead = await Run.remoteHeadOf(sandbox.backend, repoDir, c, online)
      run.usesChangesets = await Run.publishesWithChangesets(sandbox.backend, repoDir)
      // Before the builder's first pass, so it can run the check it is told to run.
      await uploadChangesetCheck(sandbox.backend, run.checks)
      return run
    })
  }

  /**
   * The run's knowledge feed, or none when the run gets no base (`knowledge: false`, #843): then a copy that a
   * restored disk still holds, from a run that had one, is removed before any agent starts.
   */
  static async knowledgeFeed(
    c: RunContext,
    backend: SandboxBackend,
  ): Promise<KnowledgeFeed | undefined> {
    if (c.knowledge !== false) {
      return KnowledgeFeed.open(c.deps.knowledge, backend, c.row.repository, { taskId: c.taskId })
    }
    if (c.resuming) await must(backend, `rm -rf ${SANDBOX_KNOWLEDGE_DIR}`)
    return undefined
  }

  /**
   * Puts the repository on the task's branch. A resumed run already has its checkout, on its branch,
   * inside the snapshot. The SDK's provisioner clones with `--` and the `ext::` transport off. The work
   * starts from the integration branch: `workspace`, or the one the owner chose for the repository.
   */
  /** Whether the clone has `.changeset/config.json`; only an answer of `yes` counts. */
  private static async publishesWithChangesets(backend: SandboxBackend, repoDir: string) {
    const found = await must(
      backend,
      `test -f ${repoDir}/.changeset/config.json && echo yes || echo no`,
    )
    return found.stdout.trim() === 'yes'
  }

  /**
   * A run sent back continues on the task's branch only while GitHub has it. A task resolved with no change
   * never pushed one, and a retry deletes it: fetching it would fail the task before any agent read the note
   * (getloopscale/loopfactory#54). Such a run starts over instead, and keeps what was asked for its prompt.
   */
  private static async withoutLostBranch(c: RunContext): Promise<RunContext> {
    if (!c.continuation) return c
    const head = await c.api.branchHead(c.row.repository, c.token, c.branch)
    return head ? c : { ...c, continuation: undefined, startingOver: c.continuation }
  }

  /**
   * A send-back for a conflict with the integration branch is told which files git finds in conflict. When
   * git cannot say, the agent keeps the note as it was: a guessed list would send it to the wrong files.
   * The context is changed in place, never copied: the GitHub renewal writes its tokens on this object, and a
   * copy would keep the first token for the whole run (getloopscale/loopfactory#869).
   */
  private static async withConflictFiles(
    c: RunContext,
    backend: SandboxBackend,
    repoDir: string,
    baseSha: string,
  ): Promise<RunContext> {
    const feedback = c.continuation?.feedback
    if (!c.continuation || !feedback?.startsWith(CONFLICT_NOTE_OPENING)) return c
    try {
      const files = await conflictingFiles(backend, `git -C ${repoDir}`, baseSha)
      c.continuation = { ...c.continuation, feedback: withConflictFiles(feedback, files) }
    } catch {
      // The note stays as it was.
    }
    return c
  }

  /**
   * The clone and the fetch of the branch are the factory's own git: `online` attaches the credential for each of
   * them alone, and every local step (the checkout, `rev-parse`) runs without it. The private Go modules of the
   * checkout are downloaded last, with a read token for their repositories held by `withToken` (#1605), so no
   * check or agent needs a credential to build.
   */
  private static async checkout(
    c: RunContext,
    backend: SandboxBackend,
    online: GithubStep,
    withToken: ReadTokenStep,
    restored: boolean,
  ) {
    const { resuming, continuation, branch, row } = c
    if (restored && resuming) return { repoDir: resuming.repoDir, baseSha: resuming.baseSha }
    const { repoDir } = await cloneRepository(
      backend,
      {
        repoUrl: githubUrl(row.repository),
        ref: integrationBranch(c.repo),
        instanceId: INSTANCE,
      },
      online,
    )
    const baseSha = (await must(backend, `git -C ${repoDir} rev-parse HEAD`)).stdout.trim()
    if (continuation || (resuming && (await c.api.branchHead(row.repository, c.token, branch)))) {
      // The agent's earlier work is on the remote branch; start from it, not from the default branch.
      const network = networkGit(repoDir, githubUrl(row.repository))
      await must(backend, network.prepare)
      await online(() => must(backend, `${network.git} fetch origin ${branch}`))
      await must(backend, `git -C ${repoDir} checkout -B ${branch} FETCH_HEAD`)
    } else {
      await must(backend, `git -C ${repoDir} checkout -b ${branch}`)
    }
    // What the token may read comes from the integration branch's commit, never from a branch an agent wrote.
    await downloadPrivateGoModules(backend, repoDir, row.repository.split('/')[0]!, {
      trustedRef: baseSha,
      mintRead: async (repositories) =>
        (await c.deps.github.installationToken(row.repository, { read: repositories })).token,
      online: withToken,
    })
    return { repoDir, baseSha }
  }

  /**
   * The commit on GitHub's `branch`, or empty when the branch does not exist. A run started again after its
   * process died finds the dead run's commits there; it replaces them, as a Retry does, but keeps the pull
   * request open (getloopscale/loopfactory#2).
   */
  private static async remoteHeadOf(
    backend: SandboxBackend,
    repoDir: string,
    c: RunContext,
    online: GithubStep,
  ) {
    const network = networkGit(repoDir, githubUrl(c.row.repository))
    await must(backend, network.prepare)
    const listed = await online(() =>
      must(backend, `${network.git} ls-remote origin refs/heads/${c.branch}`),
    )
    return listed.stdout.trim().split(/\s/)[0] ?? ''
  }

  private async skillConfig(who: CodingHarness): Promise<SkillConfig> {
    return who.name === 'loopcode'
      ? emptyConfig()
      : overlaidSkills(
          await activeSkills(this.c.deps.db, this.c.row.repository),
          this.c.row.repository,
          // A run built around a single pass (its unit tests) can come without the repository's settings.
          this.c.repo?.overlay,
        )
  }

  /** Runs the agent, books its cost and session, and turns a quota stop into its own error. */
  private async settle(
    who: CodingHarness,
    role: 'builder' | 'planner' | 'reviewer' | 'merger' | 'security' | 'lens',
    attempt: number,
    call: PassCall,
    firstConfig?: SkillConfig,
  ): Promise<HarnessResult> {
    const { db } = this.c.deps
    const { taskId } = this.c
    this.transcript ??= await Transcript.open(db, taskId)
    const started = Date.now()
    const firstSeq = this.transcript.last + 1
    let installed: SkillBundle[] = []
    const invoke = async (config?: SkillConfig) => {
      const repo = this.c.row.repository
      const trusted = this.c.knowledge !== false
      const skills =
        who.name === 'loopcode'
          ? []
          : selectSkills(
              config ?? (await this.skillConfig(who)),
              repo,
              role,
              this.checkoutSkills,
              trusted,
            )
      const result = await call(
        this.transcript!.sink(transcriptRole(role), attempt),
        liveFor(db, taskId, role),
        {
          skills,
          onSkillsInstalled: () => {
            installed = skills
          },
        },
      )
      if (result.ok) installed = skills
      return result
    }
    let result: HarnessResult
    try {
      result = await invoke(firstConfig)
      if (providerRefusal(result) === 'unauthorized' && who.reauthorize) {
        await this.transcript.drain()
        result = await this.afterRefusal(who, invoke)
      }
    } catch (error) {
      await endLive(taskId)
      await this.transcript.drain()
      // Setup can fail before dispatch. Only report the last confirmed installation.
      await recordPass(db, {
        skills: origins(installed),
        taskId,
        role,
        harness: who.name,
        model: who.model ?? null,
        effort: who.effort ?? null,
        attempt,
        durationMs: Date.now() - started,
        ok: false,
        eventFrom: firstSeq,
        eventTo: this.transcript.last,
      })
      throw error
    }
    await endLive(taskId)
    // Each call the trust layer refused is an enforcement event of the pass (#1957).
    const guarded = result.toolGuard
    if (guarded?.blocks.length) {
      const sink = this.transcript.sink(transcriptRole(role), attempt)
      for (const block of guarded.blocks)
        sink({ kind: 'enforcement', tool: block.tool, content: block.reason })
    }
    await this.transcript.flush()
    // A resumed Claude Code session reports its running total; the pass is booked at what it cost (#1783).
    result = await passCostOf(db, who.name, result, taskId)
    this.cost += result.costUsd ?? 0
    await db.update(task).set({ costUsd: this.cost }).where(eq(task.id, taskId))
    await recordPass(db, {
      skills: origins(installed),
      taskId,
      role,
      harness: who.name,
      // What the agent says it ran, else what it was told; null when neither is known, never a guess.
      model:
        result.model === undefined ||
        (role === 'security' && (!result.model?.trim() || result.model.trim() === 'default'))
          ? (who.model ?? null)
          : result.model,
      effort: who.effort ?? null,
      tokensIn: result.tokensIn ?? null,
      tokensOut: result.tokensOut ?? null,
      modelUsage: result.modelUsage ?? null,
      attempt,
      costUsd: result.costUsd ?? null,
      costEstimated: result.costEstimated ?? false,
      durationMs: Date.now() - started,
      ok: result.ok,
      quota: result.quota !== undefined,
      sessionId: result.sessionId ?? null,
      eventFrom: firstSeq,
      eventTo: this.transcript.last,
      conversation:
        role === 'builder' && attempt === 1 && this.c.continuation?.conversation === true,
    })
    await this.keepSession(who, role, result)
    await this.recordToolGuard(who, role, result)
    // A builder cut at its limit goes on to `failUnfinished`, which keeps what it wrote before the quota is told.
    if (providerRefusal(result) === 'quota' && !(role === 'builder' && result.timedOut))
      throw this.quotaStop(who, result)
    return result
  }

  /**
   * Records on the stage what the trust layer's inline guard did to the pass's tool calls, or that the agent ran
   * unguarded while the trust layer is on, and fails the run when the guard could not be reached (#1957).
   */
  private async recordToolGuard(who: CodingHarness, role: string, result: HarnessResult) {
    const counts = result.toolGuard
    const unguarded = !who.toolGuarded && trustGuardUrl() !== undefined
    if (counts || unguarded) {
      await addToolGuardCounts(this.c.deps.db, this.c.taskId, role, {
        blocked: counts?.blocked ?? 0,
        modified: counts?.modified ?? 0,
        ...(unguarded ? { unguarded: true } : {}),
      })
    }
    const outage = guardOutage(role, counts)
    if (outage) throw outage
  }

  /** Keeps the pass's CLI session in the database, so a new sandbox can resume it. A failure is logged, never the run's. */
  private async keepSession(who: CodingHarness, role: string, result: HarnessResult) {
    if (!result.sessionId || !who.sessionFolder || !SESSION_ROLES.includes(role)) return
    const key = { taskId: this.c.taskId, role: role as SessionRole }
    try {
      await saveSession(this.c.deps.db, this.backend, who, { ...key, sessionId: result.sessionId })
    } catch (error) {
      console.warn(`agent_session_not_kept task=${key.taskId} role=${role}: ${String(error)}`)
      // The old archive is of an earlier pass: it must not pass for this one.
      await this.c.deps.db
        .delete(agentSession)
        .where(and(eq(agentSession.taskId, key.taskId), eq(agentSession.role, role)))
        .catch(() => undefined)
    }
  }

  private quotaStop(who: CodingHarness, result: HarnessResult): QuotaStop {
    const quota = result.quota
    if (!quota) throw new Error('a quota stop needs a quota')
    const resets = quota.resetsAt ? `, resets ${quota.resetsAt}` : ''
    return new QuotaStop(`the ${who.name} quota ran out${resets}: ${quota.message}`, quota.resetsAt)
  }

  /**
   * The provider refused the agent's login. Renews it once for the token the sandbox signs with, gives the
   * firewall the new one, and runs the pass again. A login that cannot be renewed, or is refused again, is a
   * fault of the environment, not of the work: the task waits to retry, and the owner connects Codex again.
   */
  private async afterRefusal(
    who: CodingHarness,
    invoke: () => Promise<HarnessResult>,
  ): Promise<HarnessResult> {
    const refused = `the ${who.name} login was refused by the provider`
    const rules = this.spec.egress
    const at = rules.findIndex((rule) => rule.domain === 'chatgpt.com')
    const installed = rules[at]?.headers?.authorization?.replace(/^Bearer /, '')
    if (!who.reauthorize || at < 0 || !installed) {
      throw new StageFailure(`${refused}: connect Codex again from the Setup page`)
    }
    try {
      const push = refreshers.get(rules)
      for (const rule of await who.reauthorize(this.backend, installed)) {
        if (push) await push.replace(rule)
        else {
          const i = rules.findIndex((known) => known.domain === rule.domain)
          if (i >= 0) rules[i] = rule
          await this.sandbox.updateEgress?.(rules)
        }
      }
    } catch (error) {
      throw new StageFailure(
        `Codex login was refused and could not be renewed (${error instanceof Error ? error.message : String(error)}): connect Codex again from the Setup page`,
      )
    }
    const again = await invoke()
    if (providerRefusal(again) === 'unauthorized') {
      const now = rules[at]?.headers?.authorization?.replace(/^Bearer /, '')
      if (now) await who.markRefused?.(now).catch(() => {})
      throw new StageFailure(
        'Codex login was refused again after it was renewed: connect Codex again from the Setup page',
      )
    }
    return again
  }

  /**
   * Parks the run on the question the builder's summary ends with, if it ends with one. A fact the agent
   * left is not part of its question, wherever it put it. In a repository whose owner turned questions
   * off, nobody is there to answer, so the summary is only a summary and the run goes on (#871).
   */
  private async askIfAsked(summary: string, attempt: number): Promise<void> {
    if (this.c.repo.askQuestions === false) return
    const asked = parseQuestion(withoutLearned(summary))
    if (asked) await this.ask(asked, attempt)
  }

  /**
   * Parks the run. The disk is saved to a snapshot (which stops the sandbox), the question goes to the
   * issue, and everything a resume needs is stored. Never returns: the run ends here.
   */
  private async ask(text: string, attempt: number): Promise<never> {
    const { deps, taskId, row, api, state } = this.c
    if (!this.sandbox.snapshot || !deps.sandbox.restore) {
      throw new StageFailure(
        `the agent asked a question, but ${deps.sandbox.name} cannot save a sandbox to wait: ${text}`,
      )
    }
    if (!this.sessionId) {
      throw new StageFailure(`the agent asked a question but gave no session to resume: ${text}`)
    }
    const sessionId = this.sessionId
    state.current = 'waiting'
    const snapshotId = await this.sandbox.snapshot()
    let commentId: string
    // A rewrite of the question by `plain()`, reported once the question is stored (#1960).
    const rewrites: EnforcementEvent[] = []
    try {
      // The row first and the comment after, in one transaction: a row that cannot be stored posts no question
      // nobody would read the answer to, and a comment that fails leaves no row.
      commentId = await deps.db.transaction(async (tx) => {
        const [{ id }] = await tx
          .insert(questionTable)
          .values({
            taskId,
            body: text,
            commentId: '',
            snapshotId,
            sessionId,
            harness: this.builder.name,
            repoDir: this.repoDir,
            baseSha: this.baseSha,
            attempt,
            costUsd: this.cost,
          })
          .returning({ id: questionTable.id })
        const posted = await api.commentOnIssue(
          row.repository,
          this.c.token,
          row.issueNumber,
          questionComment(taskId, text, {
            key: `question/${id}`,
            to: (event) => rewrites.push(event),
          }),
        )
        await tx.update(questionTable).set({ commentId: posted }).where(eq(questionTable.id, id))
        return posted
      })
    } catch (error) {
      await deps.sandbox.deleteSnapshot?.(snapshotId).catch(() => {})
      throw error
    }
    rewrites.forEach(reportEnforcement)
    await enterRunStage(deps.db, taskId, 'waiting', {
      question: text,
      commentId,
      attempt,
      costUsd: this.cost,
      budgets: this.budgets(),
      ...(this.requestedChange ? { ownerRequest: this.requestedChange } : {}),
    })
    throw new Asked({ status: 'waiting', question: text })
  }

  /** The rework budgets spent so far, kept with a question so the resumed run does not get them again (#874). */
  private budgets(): ReworkBudgets {
    return {
      checkReworks: this.checkReworks,
      securityReworks: this.securityReworks,
      securitySeen: [...this.securitySeen],
      lensReworks: this.lensReworks,
    }
  }

  /**
   * Restore the budgets and owner request from this question's waiting event. Only an explicit
   * change request on the claimed answer replaces the request the run already had.
   */
  private async restoreWaitingState(resuming: Parked): Promise<void> {
    const rows = await this.c.deps.db
      .select()
      .from(stageEvent)
      .where(and(eq(stageEvent.taskId, this.c.taskId), eq(stageEvent.stage, 'waiting')))
      .orderBy(desc(stageEvent.id))
    const asked = rows.find(
      (r) => (r.detail as { commentId?: unknown } | null)?.commentId === resuming.commentId,
    )
    const prior = (asked?.detail as { ownerRequest?: unknown } | null)?.ownerRequest
    const change = resuming.answerReplies?.find(
      (reply) => reply.source === 'board' && reply.verifiedOwner && reply.requestChanges === true,
    )
    this.requestedChange = change?.text ?? (typeof prior === 'string' ? prior : undefined)
    const kept = budgetsOf(asked?.detail)
    this.checkReworks = kept.checkReworks
    this.securityReworks = kept.securityReworks
    for (const key of kept.securitySeen) this.securitySeen.add(key)
    this.lensReworks = kept.lensReworks
  }

  /** The facts the builder left with `LEARNED:`, kept for the knowledge base of this project. */
  private async keepLearned(summary: string): Promise<void> {
    const facts = parseLearned(summary)
    if (facts.length === 0 || !this.feed?.delivered) return
    const { deps, taskId, row } = this.c
    await deps.knowledge?.keep(
      facts.map((body) => ({
        repository: row.repository,
        kind: 'learned',
        body,
        taskId,
        issueNumber: row.issueNumber,
        baseSha: this.baseSha,
      })),
    )
  }

  /** The questions the builder left with `KNOWLEDGE_GAP:`, kept for the owner to answer with a rule. */
  private async keepGaps(summary: string): Promise<void> {
    const questions = parseGaps(summary)
    if (questions.length === 0 || !this.feed?.delivered) return
    const { deps, taskId, row } = this.c
    await deps.knowledge?.keepGaps(
      questions.map((question) => ({
        repository: row.repository,
        question,
        taskId,
        issueNumber: row.issueNumber,
        role: 'builder' as const,
        baseSha: this.baseSha,
      })),
    )
  }

  /**
   * A run that found nothing to change in an issue is worth remembering: the next run on the same issue
   * starts from what this one found, instead of finding it again.
   */
  private async keepNoChange(): Promise<void> {
    const { deps, taskId, row, issue, continuation } = this.c
    if (continuation || !this.feed?.delivered) return
    const said = this.summary ? ` The agent said: ${oneLine(this.summary).slice(0, 1500)}` : ''
    await deps.knowledge?.keep([
      {
        repository: row.repository,
        kind: 'no-change',
        body: `Issue ${itemRef(row)} (${oneLine(issue.title)}): a run starting from ${this.baseSha} found nothing to change.${said}`,
        taskId,
        issueNumber: row.issueNumber,
        baseSha: this.baseSha,
      },
    ])
  }

  /**
   * Whether the checkout started from the work branch GitHub holds rather than from the base: a continuation
   * checks that branch out, and a run resumed from a snapshot comes back on whatever its first run had.
   */
  private async startedFromBranch(): Promise<boolean> {
    if (!this.remoteHead) return false
    const head = (await must(this.backend, `git -C ${this.repoDir} rev-parse HEAD`)).stdout.trim()
    return head !== this.baseSha
  }

  /**
   * A builder that changed nothing because it waits for an open issue ends the run as blocked by it, like a
   * task whose issue declares the blocker (`retry-due` reads it again); one that names a release or branch that
   * does not exist ends it as `BLOCKED_NO_CHANGE`, which no playbook sends back. Anything else is a plain no change.
   */
  private async refuseWhenBlocked(): Promise<void> {
    const { deps, row } = this.c
    const said = this.summary
    const open = await openAmong(
      { ...deps, fetchIssue: deps.fetchIssue },
      row.repository,
      blockersNamed(said, { repository: row.repository, number: row.issueNumber }),
    ).catch((error: unknown) => {
      // An issue that cannot be read now is no evidence of a blocker: the run ends as a plain no change.
      console.error(
        JSON.stringify({
          event: 'blocker_read_failed',
          taskId: this.c.taskId,
          error: errorMessage(error),
        }),
      )
      return []
    })
    if (open.length > 0) throw new BlockedByOpenIssues(open)
    const missing = unavailableNamed(said)
    if (missing)
      throw new StageFailure(
        `${BLOCKED_NO_CHANGE}. The agent said: ${oneLine(missing).slice(0, 700)}`,
      )
  }

  private async hasNothingToCommit(): Promise<boolean> {
    const pending = await must(this.backend, `git -C ${this.repoDir} status --porcelain`)
    return pending.stdout.trim() === '' && !(await this.hasUnpushedCommits())
  }

  /**
   * Whether the branch has commits GitHub does not: the agent may commit by itself, as `git merge` does, and
   * leave nothing uncommitted. Counted from the head the branch had on GitHub, or from the base on a new one.
   */
  private async hasUnpushedCommits(): Promise<boolean> {
    const since = this.remoteHead || this.baseSha
    const counted = await must(
      this.backend,
      `git -C ${this.repoDir} rev-list --count ${since}..HEAD`,
    )
    return Number(counted.stdout.trim()) > 0
  }

  /**
   * Runs one of the factory's own git steps that reaches GitHub (a fetch, a push) with the GitHub credential on
   * the firewall, with `token` when given, and takes it off after. Everything else, every agent pass and every
   * round of checks, runs with no credential to GitHub.
   */
  private online<T>(step: () => Promise<T>, token?: string): Promise<T> {
    return gateOf(this.spec.egress).during(step, token)
  }

  /** Where the integration branch is fetched from, with the credential on for the fetch alone. */
  private get integrationRemote(): IntegrationRemote {
    return {
      integration: integrationBranch(this.c.repo),
      url: githubUrl(this.c.row.repository),
      online: (step) => this.online(step),
    }
  }

  /** The git directory of a step that reaches GitHub, built afresh; its local commands run with no credential. */
  private async network(): Promise<string> {
    const network = networkGit(this.repoDir, githubUrl(this.c.row.repository))
    await must(this.backend, network.prepare)
    return network.git
  }

  /**
   * The paths the commits about to be pushed touch: those since the head GitHub has for the branch, or since the
   * base when the clone does not hold that head. Renames count both names, and a merge counts the files its own
   * resolution changed (`--cc`), not what it brought in.
   */
  private async outgoingPaths(): Promise<string[]> {
    const known =
      this.remoteHead !== '' &&
      (await this.backend.execute(`${this.git} cat-file -e ${this.remoteHead}^{commit}`))
        .exitCode === 0
    const since = known ? this.remoteHead : this.baseSha
    const listed = await must(
      this.backend,
      `${this.git} log --format= --name-only --no-renames --cc ${since}..HEAD`,
    )
    return listed.stdout
      .split('\n')
      .map((path) => path.trim())
      .filter(Boolean)
  }

  /**
   * A token with `workflows` for a push whose commits touch `.github/workflows`, which GitHub refuses from any
   * other; undefined for every other push, which goes with the run's own token, without it.
   */
  private async pushToken(): Promise<string | undefined> {
    const paths = await this.outgoingPaths()
    if (!paths.some((path) => path.startsWith('.github/workflows/'))) return undefined
    const { deps, row } = this.c
    return (await deps.github.installationToken(row.repository, { workflows: true })).token
  }

  /** Whether this run already made its open pull request a draft before pushing to it. */
  private drafted = false

  /**
   * A repository that keeps its own merge (`delivery: 'pull_request'`) runs its CI once, on the head the factory hands
   * over: the pull request is a draft while the run pushes to it, and `openForMerge` marks it ready at the end. So an
   * open pull request is made a draft before the run's first push. A repository the factory integrates, and work with
   * no pull request yet, are left as they are.
   */
  private async draftBeforePush(): Promise<void> {
    const { repo, row } = this.c
    if (this.drafted || repo.delivery !== 'pull_request' || !row.pullRequestUrl) return
    await this.holdForPerson(row.pullRequestUrl)
    this.drafted = true
  }

  /** Commits whatever the agent left in the checkout and pushes it. Returns the new head. */
  private async commitAndPush(message: string, detail: Record<string, unknown>): Promise<string> {
    const { deps, taskId, branch, state } = this.c
    const { backend, git } = this
    state.current = 'push'
    await enterRunStage(deps.db, taskId, 'push', { branch, ...detail })
    const changes = await must(backend, `git -C ${this.repoDir} status --porcelain`)
    const uncommitted = changes.stdout.trim() !== ''
    if (!uncommitted && !(await this.hasUnpushedCommits())) {
      // A rework that changed nothing is the reviewer's business, not a fact about the issue.
      if (!detail.rework) {
        await this.refuseWhenBlocked()
        await this.keepNoChange()
      }
      throw new StageFailure(
        `${NO_CHANGE}${
          this.summary ? `. The agent said: ${oneLine(this.summary).slice(0, 700)}` : ''
        }`,
      )
    }
    // Text that came from outside (the issue title, the author) goes in by file, so none of it is
    // ever parsed by a shell (the SDK does not export its quoting helper).
    // What the agent committed by itself (a merge, say) goes as it is, with nothing added to it.
    if (uncommitted) {
      await this.writeIdentity()
      await backend.uploadFile(COMMIT_MESSAGE, `${message}\n`)
      await must(backend, `${git} add -A`)
      await must(backend, `${git} commit -F ${COMMIT_MESSAGE}`)
    }
    // A repository with a commit author gets it on every commit that leaves, a merge the agent made by itself
    // included; commits the integration branch or GitHub already has are never rewritten (#1551).
    const commitAuthor = this.c.repo.commitAuthor
    if (commitAuthor) {
      await this.writeIdentity()
      await rewriteAuthors(backend, git, commitAuthor, [
        this.remoteHead,
        this.baseSha,
        ...this.mergedHeads,
      ])
    }
    // What is about to leave the sandbox, kept so a refused push can be explained.
    const since = uncommitted ? 'HEAD~1' : this.remoteHead || this.baseSha
    const files = (await must(backend, `${git} diff --name-status ${since} HEAD`)).stdout.trim()
    try {
      // The lease makes the push fail, instead of overwriting, when someone else pushed during the run.
      const lease = `--force-with-lease=refs/heads/${branch}:${this.remoteHead}`
      // HEAD, not the local branch: an agent that ran `git checkout <sha> --` left HEAD detached, and pushing
      // the branch name then sent nothing, exited 0 and let the run verify a commit GitHub never had.
      const token = await this.pushToken()
      await this.draftBeforePush()
      const network = await this.network()
      await pushWithRetry(
        backend,
        `${network} push origin HEAD:refs/heads/${branch} ${lease}`,
        deps.pushRetryDelayMs ?? 5_000,
        (step) => this.online(step, token),
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new StageFailure(`${reason}\ncommit being pushed:\n${files.slice(0, 1500)}`)
    }
    const from = this.remoteHead || this.baseSha
    this.remoteHead = (await must(backend, `${git} rev-parse HEAD`)).stdout.trim()
    // The push event names what it changed, so a judge of the builder pass is shown that change (#2041).
    await notePushed(deps.db, taskId, { from, sha: this.remoteHead })
    return this.remoteHead
  }

  /**
   * A pass that did not finish fails the run. One cut at its time limit leaves what it wrote in the
   * checkout, which the sandbox takes away: it is committed and pushed first, and the reason names it.
   */
  private async failUnfinished(result: HarnessResult, what: string): Promise<never> {
    const plain = `${what}: ${result.summary}`
    // A quota stop keeps its reset, so the retry still waits for it, whatever became of the work.
    const stop = (note: string) =>
      result.quota
        ? new QuotaStop(
            `${this.quotaStop(this.builder, result).message}\n${note}`,
            result.quota.resetsAt,
          )
        : new StageFailure(`${plain}\n${note}`)
    if (!result.timedOut || (await this.hasNothingToCommit())) {
      throw result.quota ? this.quotaStop(this.builder, result) : new StageFailure(plain)
    }
    let sha: string
    try {
      sha = await this.commitAndPush(
        `${this.title}: work in progress, the agent reached its time limit`,
        { timedOut: true, builder: true },
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw stop(`the work could not be kept: ${reason}`)
    }
    // The task names the commit that holds the work, so a send-back continues from it: without it the coordinator
    // reads the run as one that pushed nothing, and hands the work to a person.
    await this.c.deps.db.update(task).set({ headSha: sha }).where(eq(task.id, this.c.taskId))
    throw stop(
      `the work was kept in commit ${sha} on ${this.c.branch}; send the task back to continue from it`,
    )
  }

  /** The first pass of the builder: a new one, or the session resumed with the answer it was waiting for. */
  private async firstPass(): Promise<HarnessResult> {
    const { deps, taskId, resuming } = this.c
    const timeoutMs = await this.agentTimeout()
    const { builder, backend, repoDir } = this
    const guided = this.c.continuation?.conversation ? this.c.continuation.feedback : undefined
    if (guided !== undefined) return this.guidedPass(guided, timeoutMs)
    if (resuming) {
      if (this.restored && !builder.resume)
        throw new StageFailure(`${builder.name} cannot resume a session`)
      await this.restoreWaitingState(resuming)
      await enterRunStage(deps.db, taskId, 'build', {
        ...agentFacts(builder),
        attempt: resuming.attempt,
        resumed: true,
      })
      let prompt = answerPrompt(
        resuming.body,
        resuming.answer ?? '',
        resuming.answeredBy ?? 'a person',
      )
      if (this.requestedChange) {
        prompt +=
          this.requestedChange === resuming.answer
            ? `\n\nThe answer above is the owner's change request. ${OWNER_CHANGE_RULE}`
            : `\n\nOwner's change request:\n\n${this.requestedChange}\n\n${OWNER_CHANGE_RULE}`
      }
      if (!this.restored) {
        const context = this.plan
          ? givenPlanPrompt(this.buildInput(), this.plan, 'the planner')
          : buildPrompt(this.buildInput())
        prompt = `${context}\n\nThe previous sandbox was lost. Check the checkout for earlier work.\n\n${prompt}`
      }
      return this.settle(builder, 'builder', resuming.attempt, (onEvent, live, selection) => {
        const input = {
          onEvent,
          ...selection,
          live,
          cwd: repoDir,
          timeoutMs,
          prompt: withInstructions(this.instructions, 'builder', prompt),
          role: 'builder' as const,
        }
        return this.restored
          ? builder.resume!(backend, resuming.sessionId, input)
          : builder.run(backend, input)
      })
    }
    await enterRunStage(deps.db, taskId, 'build', {
      ...agentFacts(builder),
      attempt: 1,
      ...(this.feed?.delivered ? { knowledge: this.feed.delivered } : {}),
      ...(this.planned ? { planned: true } : {}),
      ...(this.installed ? { install: installDetail(this.installed) } : {}),
    })
    if (this.plan && this.plannedBy) {
      const prompt = givenPlanPrompt(this.buildInput(), this.plan, this.plannedBy)
      return this.settle(builder, 'builder', 1, (onEvent, live, selection) =>
        builder.run(backend, {
          onEvent,
          ...selection,
          live,
          cwd: repoDir,
          timeoutMs,
          prompt: withInstructions(this.instructions, 'builder', prompt),
          role: 'builder',
        }),
      )
    }
    if (this.planned && this.sessionId) {
      const prompt = implementPlanPrompt({
        ...this.planned,
        askQuestions: this.c.repo.askQuestions,
      })
      const sessionId = this.sessionId
      return this.settle(builder, 'builder', 1, (onEvent, live, selection) =>
        builder.resume!(backend, sessionId, {
          onEvent,
          ...selection,
          live,
          cwd: repoDir,
          timeoutMs,
          prompt: withInstructions(this.instructions, 'builder', prompt),
          role: 'builder',
        }),
      )
    }
    return this.settle(builder, 'builder', 1, (onEvent, live, selection) =>
      builder.run(backend, {
        onEvent,
        ...selection,
        live,
        cwd: repoDir,
        timeoutMs,
        prompt: withInstructions(this.instructions, 'builder', buildPrompt(this.buildInput())),
        role: 'builder',
      }),
    )
  }

  /**
   * The owner's guidance (`conversation` event): the builder's stored session is put back in this sandbox and
   * resumed with the message, in the repository's working directory. Without that session the run fails and says
   * so, rather than starting a builder that knows nothing of the task. The result goes on to the checks and the
   * review as any pass does, and it is no rework attempt: the loop's counters start at their first value.
   */
  private async guidedPass(text: string, timeoutMs: number): Promise<HarnessResult> {
    const { deps, taskId } = this.c
    const { builder, backend, repoDir } = this
    if (!builder.resume) throw new StageFailure(`${builder.name} cannot resume a session`)
    const sessionId = await restoreSession(deps.db, backend, builder, { taskId, role: 'builder' })
    await enterRunStage(deps.db, taskId, 'build', {
      ...agentFacts(builder),
      attempt: 1,
      conversation: true,
    })
    const prompt = guidePrompt(text)
    return this.settle(builder, 'builder', 1, (onEvent, live, selection) =>
      builder.resume!(backend, sessionId, {
        onEvent,
        ...selection,
        live,
        cwd: repoDir,
        timeoutMs,
        prompt: withInstructions(this.instructions, 'builder', prompt),
        role: 'builder',
      }),
    )
  }

  /** The install the factory ran before the builder's first pass, when the repository has one. */
  private installed: PreparedInstall | undefined

  /** The preparation `open` timed; `start` adds the install to it and logs it. */
  private preparation: Preparation | undefined

  /**
   * Installs the project before the builder's first pass, so it can run the tests it is told to run. A failure
   * does not fail the run: the builder is told, and `verify` cleans and installs on its own. A run resumed from
   * a snapshot is not installed again: its disk was installed before it parked, and its checkout may hold the
   * builder's uncommitted work, which putting the checkout back after the install would throw away.
   */
  private async installProject(): Promise<void> {
    if (this.restored) return
    this.installed = await prepareInstall(
      this.backend,
      this.repoDir,
      this.checks,
      this.timeouts.checkMs ?? DEFAULT_CHECK_MS,
    )
  }

  /** What the builder is told about the issue and its rules, the same for the plan and the work. */
  private buildInput(): Parameters<typeof buildPrompt>[0] {
    const { row, issue, branch, startingOver } = this.c
    const sentBack = this.c.continuation ?? startingOver
    return {
      repo: row.repository,
      issueNumber: row.issueNumber,
      title: issue.title,
      body: issue.body,
      branch,
      feedback: sentBack?.feedback,
      feedbackFrom: feedbackSource(sentBack),
      ownerChange: !!this.requestedChange,
      startsOver: startingOver !== undefined,
      askQuestions: this.c.repo.askQuestions,
      knowledgeDir: this.feed?.dir,
      checks: this.checks,
      clarifications: this.c.clarifications?.filter((c) => c.origin === 'readiness'),
      installFailed: failedInstall(this.installed),
    }
  }

  /**
   * Before it changes anything, the builder writes what it will change: the files, the order, the risks,
   * the proof and what it leaves out. The plan is stored and the build continues the same session. A run
   * that continues the task (an answer, a person's changes, the repository's checks) keeps the plan the
   * task has, and so does a builder that cannot resume a session, which plans nothing here.
   */
  private async planChange(): Promise<void> {
    const { deps, taskId, resuming, continuation, state } = this.c
    if (resuming || continuation) {
      const stored = await this.storedPlan()
      // The ids the owner waived in a send-back are not held in the review (#1684).
      this.plan = stored && withWaivers(stored, await acceptanceWaivers(deps.db, taskId))
      return
    }
    if (!(deps.planFirst ?? true) || !this.builder.resume) return
    // Reading and planning is short; the rest of the pass is left to the work.
    const timeoutMs = Math.min(await this.agentTimeout(), PLAN_MS)
    const planner = this.planner ?? this.builder
    const apart = planner.name !== this.builder.name
    if (apart && !planner.resume) {
      throw new StageFailure(
        `${planner.name} cannot plan: it cannot resume a session to be asked again`,
      )
    }
    state.current = 'plan'
    const { plannerReason } = this
    await enterRunStage(deps.db, taskId, 'plan', {
      ...agentFacts(planner),
      ...(plannerReason ? { plannerReason } : {}),
    })
    const prompt = changePlanPrompt(this.buildInput())
    let plan: ChangePlan
    try {
      const first = await this.settle(planner, 'planner', 1, (onEvent, _live, selection) =>
        planner.run(this.backend, {
          onEvent,
          ...selection,
          cwd: this.repoDir,
          timeoutMs,
          prompt: withInstructions(this.instructions, 'planner', prompt),
          role: 'planner',
        }),
      )
      if (!first.ok) throw new StageFailure(`the agent did not finish the plan: ${first.summary}`)
      // The planner's session is the builder's only when they are the same agent.
      const session = first.sessionId ?? (apart ? undefined : this.sessionId)
      if (!apart) this.sessionId = session
      plan =
        parseNewChangePlan(answerOf(first)) ?? (await this.planAgain(planner, session, timeoutMs))
    } catch (error) {
      // The factory chose that planner, so its quota is no reason to stop the task: the builder plans (#1584).
      if (!(error instanceof QuotaStop) || !apart || !this.automaticPlanner) throw error
      this.planner = undefined
      this.automaticPlanner = false
      this.plannerReason = quotaSkip(planner.name, quotaReset(error))
      return this.planChange()
    }
    const discarded = await this.discardEdits()
    await deps.db.insert(changePlan).values({
      taskId,
      baseSha: this.baseSha,
      harness: planner.name,
      plan,
    })
    this.plan = plan
    this.planned = { discarded }
    this.plannedBy = apart ? planner.name : undefined
  }

  /** The planning turn ended with no plan that could be read: one more turn, asking for the plan alone. */
  private async planAgain(
    planner: CodingHarness,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<ChangePlan> {
    if (!sessionId)
      throw new StageFailure('the agent wrote no plan and gave no session to ask again')
    const again = await this.settle(planner, 'planner', 1, (onEvent, _live, selection) =>
      planner.resume!(this.backend, sessionId, {
        onEvent,
        ...selection,
        cwd: this.repoDir,
        timeoutMs,
        prompt: withInstructions(this.instructions, 'planner', planAgainPrompt()),
        role: 'planner',
      }),
    )
    if (planner.name === this.builder.name) this.sessionId = again.sessionId ?? this.sessionId
    const plan = again.ok ? parseNewChangePlan(answerOf(again)) : undefined
    if (!plan)
      throw new StageFailure(`the agent wrote no plan: ${oneLine(again.summary).slice(0, 700)}`)
    return plan
  }

  /** Puts back the checkout the planning turn was not to change. Says whether there was anything to put back. */
  private async discardEdits(): Promise<boolean> {
    const pending = await must(this.backend, `git -C ${this.repoDir} status --porcelain`)
    if (pending.stdout.trim() === '') return false
    await must(this.backend, `git -C ${this.repoDir} reset --hard ${this.baseSha}`)
    await must(this.backend, `git -C ${this.repoDir} clean -fd`)
    return true
  }

  /** The latest plan of the task, written by an earlier run. */
  private async storedPlan(): Promise<ChangePlan | undefined> {
    const [latest] = await this.c.deps.db
      .select()
      .from(changePlan)
      .where(eq(changePlan.taskId, this.c.taskId))
      .orderBy(desc(changePlan.id))
      .limit(1)
    return latest?.plan as ChangePlan | undefined
  }

  private firstMessage(): string {
    if (this.c.resuming) return `${this.title}: continue after an answer`
    if (this.c.continuation) return `${this.title}: address requested changes`
    return this.title
  }

  /**
   * A run that was sent back changed nothing, and no review approved the head of its branch: an earlier run
   * fixed what was asked and stopped before a review, or a person pushed the fix. Ending here would deliver
   * work nobody checked, so the run goes on from that head. That holds for a send-back with the factory's own
   * note too (`fromChecks`: the coordinator's after a run that ran out of time or changed nothing): the head a
   * failed check sent back was approved, so that case still reaches `checksUnanswered`.
   */
  private async unreviewedHeadLeftAsItIs(): Promise<boolean> {
    const { continuation, deps, taskId } = this.c
    if (!continuation || continuation.plain || !this.remoteHead) {
      return false
    }
    if (!(await this.hasNothingToCommit())) return false
    const [approved] = await deps.db
      .select({ id: reviewTable.id })
      .from(reviewTable)
      .where(
        and(
          eq(reviewTable.taskId, taskId),
          eq(reviewTable.sha, this.remoteHead),
          eq(reviewTable.verdict, 'approve'),
        ),
      )
      .limit(1)
    return !approved
  }

  /** The task's recorded pull request, read by its number; undefined when none is recorded or it cannot be read as one. */
  private async recordedPullRequest() {
    const { row, api } = this.c
    const number = Number(/\/pull\/(\d+)$/.exec(row.pullRequestUrl ?? '')?.[1])
    if (!this.c.continuation || !number) return undefined
    // A pull request that is gone is not one to reopen. One that could not be read is not judged as if its
    // state were known: the error fails the run, which repeats when GitHub was only failing.
    return api.readPullRequest(row.repository, this.c.token, number).catch((error: unknown) => {
      if (/^GitHub answered 404\b/.test(error instanceof Error ? error.message : ''))
        return undefined
      throw error
    })
  }

  /**
   * A task sent back on its branch whose recorded pull request is closed (not merged): GitHub keeps the old
   * head of a closed pull request, so judging it would judge a stale commit. When the agent changed nothing,
   * the run goes on with the branch's head to the checks and the review; `reopenedOrEmpty` then settles the
   * pull request before one is opened.
   */
  private async closedPullRequestContinued(): Promise<{ sha: string } | undefined> {
    const { continuation } = this.c
    if (!continuation || continuation.plain || !this.remoteHead) return undefined
    const pull = await this.recordedPullRequest()
    if (!pull || pull.state !== 'closed' || pull.merged) return undefined
    if (!(await this.hasNothingToCommit())) return undefined
    return { sha: this.remoteHead }
  }

  /**
   * Before a pull request is opened for a run sent back: when the recorded one is closed and unmerged, it is
   * reopened (GitHub moves its head to the branch) if the branch has something ahead of its base. A branch
   * with nothing ahead can have no pull request (GitHub rejects an empty one), so the task is handed over
   * with that said instead of failing after the checks and the review.
   */
  private async reopenedOrEmpty(sha: string): Promise<RunResult | undefined> {
    const { deps, taskId, row, api, branch } = this.c
    const pull = await this.recordedPullRequest()
    if (!pull || pull.state === 'open') return undefined
    const base = integrationBranch(this.c.repo)
    const ahead = await api.branchAhead(row.repository, this.c.token, base, branch)
    if (ahead && ahead.aheadBy > 0) {
      // A merged one stays merged; a closed one that GitHub will not reopen is replaced by a new one.
      if (!pull.merged) {
        await api.reopenPullRequest(row.repository, this.c.token, pull.number).catch((error) =>
          console.warn(
            JSON.stringify({
              event: 'pull_request_reopen_failed',
              taskId,
              repository: row.repository,
              pullRequest: pull.number,
              fallback: 'a new pull request is opened from the branch',
              error: String(error),
            }),
          ),
        )
      }
      return undefined
    }
    const reason = `the pull request ${pull.url} is ${pull.merged ? 'merged' : 'closed'} and the branch has nothing ahead of ${base}, so there is nothing to open a pull request for`
    await enterRunStage(deps.db, taskId, 'handoff', {
      branch,
      sha,
      reason,
      cause: 'checks_unchanged' satisfies HandoffCause,
      pullRequestUrl: pull.url,
      unchanged: true,
      agentSummary: this.summary.slice(0, 4_000),
      costUsd: this.cost,
    })
    return { status: 'handoff', branch, sha, pullRequestUrl: pull.url, reason }
  }

  /**
   * A person asked for a change and the agent found nothing to change (the test was already there,
   * say). That is an answer, not a failure: the pull request stays as it was, and the person reads why.
   * Work that waited for nothing goes back to a person; work whose head is the commit it last finished on
   * goes back to `done` and its wait (#1627).
   */
  private async answeredWithNoChange(first: HarnessResult): Promise<RunResult | undefined> {
    const { deps, taskId, row, api, branch, continuation } = this.c
    // A plain continuation was asked nothing, so leaving the pull request as it is answers nothing.
    if (!continuation || continuation.plain || !row.pullRequestUrl || !row.headSha) return undefined
    if (!(await this.hasNothingToCommit())) return undefined
    if (continuation.fromChecks) return this.checksUnanswered(first)
    await api.commentOnIssue(
      row.repository,
      this.c.token,
      row.issueNumber,
      `You asked for changes. The agent left the pull request as it is:\n\n${first.summary.slice(0, 3_000)}`,
    )
    // `done` means integrated, or waiting for CI to integrate: any other work waits for a person.
    if (!(row.mergedSha || row.resolvedSha || row.awaitingCiSha)) {
      // The send-back cleared the wait, but the head is the commit the task last finished on (#1627): it goes
      // back to waiting at its ready pull request, as its `done` event delivered it.
      const finished = finishedDelivery(await this.lastDone(), row.headSha)
      if (finished) {
        await enterRunStage(
          deps.db,
          taskId,
          'done',
          {
            branch,
            sha: row.headSha,
            pullRequestUrl: row.pullRequestUrl,
            ...finished,
            unchanged: true,
            agentSummary: first.summary.slice(0, 4_000),
            costUsd: this.cost,
          },
          { awaitingCiSha: row.headSha },
        )
        return {
          status: 'done',
          branch,
          sha: row.headSha,
          pullRequestUrl: row.pullRequestUrl,
          summary: first.summary,
        }
      }
      const held = await this.previousHandoff()
      const reason = `the rework changed nothing, so the work still waits for a person${held.reason ? `: ${held.reason}` : ''}`
      await this.holdForPerson(row.pullRequestUrl)
      await enterRunStage(deps.db, taskId, 'handoff', {
        branch,
        sha: row.headSha,
        reason,
        heldReason: held.reason ?? null,
        ...(held.cause ? { cause: held.cause } : {}),
        pullRequestUrl: row.pullRequestUrl,
        unchanged: true,
        agentSummary: first.summary.slice(0, 4_000),
        costUsd: this.cost,
      })
      return {
        status: 'handoff',
        branch,
        sha: row.headSha,
        pullRequestUrl: row.pullRequestUrl,
        reason,
      }
    }
    await enterRunStage(deps.db, taskId, 'done', {
      branch,
      sha: row.headSha,
      pullRequestUrl: row.pullRequestUrl,
      unchanged: true,
      agentSummary: first.summary.slice(0, 4_000),
      costUsd: this.cost,
    })
    return {
      status: 'done',
      branch,
      sha: row.headSha,
      pullRequestUrl: row.pullRequestUrl,
      summary: first.summary,
    }
  }

  /** The detail of the task's latest `done` event, or nothing when it never finished. */
  private async lastDone(): Promise<unknown> {
    const { deps, taskId } = this.c
    const [done] = await deps.db
      .select({ detail: stageEvent.detail })
      .from(stageEvent)
      .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'done')))
      .orderBy(desc(stageEvent.id))
      .limit(1)
    return done?.detail
  }

  /**
   * Leaves the pull request of work handed to a person as a draft with auto-merge off, whatever an earlier pass
   * left on it (#1073): GitHub would otherwise merge it once its checks pass, and nobody would read it. A
   * refusal of GitHub fails the run rather than hand over work that is not held; a pull request that is gone
   * (404) has nothing to merge.
   */
  private async holdForPerson(url: string | null) {
    const number = pullRequestNumber(url)
    if (number === undefined) return
    const { row, api } = this.c
    return holdPullRequest(api, row.repository, this.c.token, number, { draft: true }).catch(
      (error: unknown) => {
        if (/^GitHub answered 404\b/.test(error instanceof Error ? error.message : '')) return
        throw error
      },
    )
  }

  /**
   * The handoff the run was sent back from, with its cause and the reason it was first held for (never the
   * reason of an unchanged send-back, so repeated ones do not stack their prefix). Empty when the last
   * ending was not a handoff; an older handoff has no cause and none is invented.
   */
  private async previousHandoff(): Promise<{ cause?: HandoffCause; reason?: string }> {
    const { deps, taskId } = this.c
    const [ended] = await deps.db
      .select()
      .from(stageEvent)
      .where(and(eq(stageEvent.taskId, taskId), inArray(stageEvent.stage, ENDING_STAGES)))
      .orderBy(desc(stageEvent.id))
      .limit(1)
    if (!ended || ended.stage !== 'handoff') return {}
    const detail = (ended.detail ?? {}) as Record<string, unknown>
    const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
    return {
      cause: text(detail.cause) as HandoffCause | undefined,
      // `heldReason` is there, null when nothing held it, on every handoff of an unchanged send-back.
      reason: 'heldReason' in detail ? text(detail.heldReason) : text(detail.reason),
    }
  }

  /**
   * The repository's required checks failed and the agent changed nothing, saying why (often a check that
   * fails on the integration branch too). Its auto-merge is already off and its wait over, so leaving the
   * task done would leave it nowhere: it goes to a person, with the agent's words on the issue.
   */
  private async checksUnanswered(first: HarnessResult): Promise<RunResult> {
    const { deps, taskId, row, api, branch } = this.c
    const evidence = evidenceOfNote(this.c.continuation?.feedback ?? '')
    const reason =
      "the repository's required checks failed and the agent changed nothing, saying why below" +
      (evidence ? `. What the failed checks reported:\n\n${evidence}` : '')
    const said = first.summary.slice(0, 3_000)
    await this.holdForPerson(row.pullRequestUrl)
    await api.commentOnIssue(
      row.repository,
      this.c.token,
      row.issueNumber,
      `The repository's required checks failed on ${row.pullRequestUrl}, and the agent left it as it is:\n\n${said}${evidence ? `\n\nWhat the failed checks reported:\n\n${evidence}` : ''}`,
    )
    await enterRunStage(deps.db, taskId, 'handoff', {
      branch,
      sha: row.headSha,
      reason,
      cause: 'checks_unchanged' satisfies HandoffCause,
      pullRequestUrl: row.pullRequestUrl,
      unchanged: true,
      agentSummary: first.summary.slice(0, 4_000),
      costUsd: this.cost,
    })
    return {
      status: 'handoff',
      branch,
      sha: row.headSha!,
      pullRequestUrl: row.pullRequestUrl!,
      reason,
    }
  }

  /**
   * The builder changed nothing on a new issue and says the code already does what it asks. That is a claim:
   * the checks run at the commit the run started from and the reviewer checks it against the code. When
   * both agree, the issue is closed with that evidence and the task is delivered without a pull request;
   * otherwise it goes to a person with what did not hold.
   */
  private async resolvedAlready(first: HarnessResult): Promise<RunResult | undefined> {
    const { deps, taskId, row, api, continuation, state } = this.c
    if (continuation || (await this.startedFromBranch())) return undefined
    if (!(await this.hasNothingToCommit())) return undefined
    // A builder that waits for something that does not exist yet claims nothing is resolved.
    await this.refuseWhenBlocked()
    // Fixes that change the start commit make this a change after all: it goes on to be committed, checked
    // and reviewed like any other, instead of a claim the checks backed only after the fix.
    const fixed = await this.applyFixes(this.baseSha, {
      costUsd: first.costUsd,
      agentSummary: first.summary.slice(0, 4_000),
      sessionId: this.sessionId,
    })
    if (fixed.fixedFrom) {
      this.pushedFix = fixed.sha
      return undefined
    }
    await this.keepNoChange()
    const said = `The agent said: ${oneLine(first.summary).slice(0, 700)}`
    const at = this.baseSha.slice(0, 7)
    const checked = await this.verify(this.baseSha, 1, { publish: false, fixed })
    if (!checked.verdict.open) {
      throw new StageFailure(
        `${NO_CHANGE}, and the checks did not pass at ${at}: ${checked.verdict.reasons.join('; ')}. ${said}`,
      )
    }
    const outcome = await this.reviewClaim(first.summary)
    const refuted = `${NO_CHANGE}, and the reviewer did not confirm the issue is resolved: ${outcome.summary}.`
    if (outcome.verdict === 'changes' && this.builder.resume && this.sessionId) {
      const after = await this.buildAfterRefutedClaim(outcome)
      if (after.changed) return undefined
      throw new StageFailure(
        `${refuted} Sent back with the review, the agent still changed nothing and said: ${oneLine(withoutLearned(after.summary)).slice(0, 700)}`,
      )
    }
    if (outcome.verdict !== 'approve') throw new StageFailure(`${refuted} ${said}`)
    state.current = 'done'
    await api.commentOnIssue(
      row.repository,
      this.c.token,
      row.issueNumber,
      resolvedComment({
        sha: this.baseSha,
        claim: first.summary,
        reviewer: this.reviewer.name,
        builder: this.builder.name,
        review: outcome.summary,
        rows: checked.here,
        repository: row.repository,
      }),
    )
    await api.closeIssue(row.repository, this.c.token, row.issueNumber)
    await enterRunStage(
      deps.db,
      taskId,
      'done',
      {
        sha: this.baseSha,
        resolved: true,
        agentSummary: first.summary.slice(0, 4_000),
        review: outcome.summary,
        costUsd: this.cost,
      },
      { headSha: this.baseSha, resolvedSha: this.baseSha },
    )
    return { status: 'resolved', sha: this.baseSha, summary: first.summary }
  }

  /**
   * The builder said nothing needed changing and the reviewer found the issue is not resolved: the
   * review goes back to the builder's own session, once. A change it then makes takes the normal way
   * (push, checks, review); no change ends the run with what it said.
   */
  private async buildAfterRefutedClaim(
    outcome: ReviewVerdict,
  ): Promise<{ changed: boolean; summary: string }> {
    const { deps, taskId, state } = this.c
    const timeoutMs = await this.agentTimeout()
    state.current = 'build'
    await enterRunStage(deps.db, taskId, 'build', {
      ...agentFacts(this.builder),
      attempt: 1,
      refuted: true,
    })
    const result = await this.settle(this.builder, 'builder', 1, (onEvent, live, selection) =>
      this.builder.resume!(this.backend, this.sessionId!, {
        onEvent,
        ...selection,
        live,
        cwd: this.repoDir,
        timeoutMs,
        role: 'builder',
        prompt: withInstructions(
          this.instructions,
          'builder',
          notResolvedPrompt({
            summary: outcome.summary,
            findings: outcome.findings,
            checks: this.checks,
          }),
        ),
      }),
    )
    if (!result.ok) await this.failUnfinished(result, 'the agent did not finish')
    await this.keepLearned(result.summary)
    await this.keepGaps(result.summary)
    this.sessionId = result.sessionId ?? this.sessionId
    await this.askIfAsked(result.summary, 1)
    this.summary = result.summary
    return { changed: !(await this.hasNothingToCommit()), summary: result.summary }
  }

  /**
   * A pass of the reviewer. A reviewer the factory picked itself that is refused for quota hands the pass to the
   * next one, down to the builder in a fresh session, rather than stopping the task until the reset (#1584). An
   * agent someone chose, or the builder, keeps the quota stop. `reason` is the newest skip reason, when it moved.
   */
  private async reviewerPass(
    attempt: number,
    stage: () => Record<string, unknown>,
    call: PassCall,
    config?: SkillConfig,
  ): Promise<{ result: HarnessResult; reason?: string }> {
    let reason: string | undefined
    for (;;) {
      try {
        return {
          result: await this.settle(this.reviewer, 'reviewer', attempt, call, config),
          reason,
        }
      } catch (error) {
        if (!(error instanceof QuotaStop) || !this.candidates.length) throw error
        if (this.reviewer === this.builder) throw error
        this.exhausted.set(this.reviewer.name, quotaReset(error))
        reason = await this.chooseReviewer()
        // The next reviewer reads its own skills.
        config = undefined
        await enterRunStage(this.c.deps.db, this.c.taskId, 'review', {
          ...(reason ? { reviewerReason: reason } : {}),
          ...stage(),
        })
      }
    }
  }

  /** A quota can expire or another task can hit it between two rounds of the same run. */
  private async chooseReviewer() {
    if (!this.candidates.length) return
    const { deps } = this.c
    const { reviewer, reason } = await selectReviewer(
      deps,
      this.candidates,
      this.builder,
      this.exhausted,
    )
    if (reviewer !== this.reviewer) {
      const lens = deps.lens?.(reviewer.name) ?? reviewer
      for (const agent of [reviewer, lens]) {
        if (this.prepared.has(agent.name)) continue
        const rules = await agent.egress()
        if (rules.length) {
          assertIsolated({ ...this.spec, egress: rules })
          const firewall = refreshers.get(this.spec.egress)
          if (!firewall) throw new Error('cannot update the reviewer firewall rules')
          await firewall.extend(rules)
        }
        await agent.prepare?.(this.backend)
        this.prepared.add(agent.name)
      }
      this.reviewer = reviewer
      this.lens = lens
    }
    return reason || undefined
  }

  /** Has the reviewer check, without changing anything, that the code already resolves the issue. */
  private async reviewClaim(claim: string): Promise<ReviewVerdict> {
    const { deps, taskId, row, issue, state } = this.c
    state.current = 'review'
    let reviewerReason = await this.chooseReviewer()
    const stage = () => ({
      sha: this.baseSha,
      attempt: 1,
      reviewer: this.reviewer.name,
      resolved: true,
    })
    await enterRunStage(deps.db, taskId, 'review', {
      ...(reviewerReason ? { reviewerReason } : {}),
      ...stage(),
    })
    const pass = await this.reviewerPass(1, stage, (onEvent, live, selection) =>
      this.reviewer.run(this.backend, {
        onEvent,
        ...selection,
        live,
        cwd: this.repoDir,
        timeoutMs: this.timeouts.reviewMs ?? DEFAULT_REVIEW_MS,
        role: 'reviewer',
        prompt: withInstructions(
          this.instructions,
          'reviewer',
          resolvedPrompt({
            repo: row.repository,
            issueNumber: row.issueNumber,
            title: issue.title,
            body: issue.body,
            baseSha: this.baseSha,
            claim: claim.slice(0, 6_000),
            knowledgeDir: this.feed?.dir,
          }),
        ),
      }),
    )
    const result = pass.result
    reviewerReason = pass.reason ?? reviewerReason
    // The reviewer reads and does not write. If it wrote anyway, none of it counts.
    await must(this.backend, `git -C ${this.repoDir} reset --hard ${this.baseSha}`)
    await must(this.backend, `git -C ${this.repoDir} clean -fd`)
    // A claim that the issue is resolved: work missing under .github/ is still missing, so no downgrade.
    const read: ReviewVerdict = result.ok
      ? parseVerdict(result.summary, { followUpPaths: false })
      : { verdict: 'invalid', summary: `the reviewer failed: ${result.summary}`, findings: [] }
    await deps.db.insert(reviewTable).values({
      taskId,
      round: 1,
      sha: this.baseSha,
      reviewer: this.reviewer.name,
      verdict: read.verdict,
      summary: reviewerReason ? `${read.summary}\n\n${reviewerReason}` : read.summary,
      findings: read.findings,
    })
    return read
  }

  /**
   * The builder's first pass, up to the first push. It ends the run early when the agent asked
   * something (the run parks) or when a person's requested change needed no change.
   */
  async start(): Promise<{ result: RunResult } | { sha: string }> {
    const prep = this.preparation
    if (this.c.continuation?.mergeBase) {
      prep?.log()
      const merged = await this.mergeBase()
      return typeof merged === 'string' ? { sha: merged } : { result: merged }
    }
    // A send-back for a conflict with the integration branch is first the factory's own merge, which keeps
    // both sides of what only appended; the agent is asked only when a conflict needs judgement.
    const mergedByFactory = await this.mergeWithoutAgent()
    if (mergedByFactory) {
      prep?.log()
      return typeof mergedByFactory === 'string'
        ? { sha: mergedByFactory }
        : { result: mergedByFactory }
    }
    await (prep ? prep.step('install', () => this.installProject()) : this.installProject())
    // The install is the last step of the preparation, so the line is logged once it ends.
    prep?.log()
    await this.planChange()
    this.c.state.current = 'build'
    const first = await this.firstPass()
    if (!first.ok) await this.failUnfinished(first, 'the agent did not finish')
    await this.keepLearned(first.summary)
    await this.keepGaps(first.summary)
    this.sessionId = first.sessionId ?? this.sessionId
    await this.askIfAsked(first.summary, this.c.resuming?.attempt ?? 1)
    this.summary = first.summary

    // Work a review never approved is not left as it is: it goes on to the checks and the review.
    if (await this.unreviewedHeadLeftAsItIs()) return { sha: this.remoteHead }
    const closed = await this.closedPullRequestContinued()
    if (closed) return closed
    const unchanged = await this.answeredWithNoChange(first)
    if (unchanged) return { result: unchanged }
    const resolved = await this.resolvedAlready(first)
    if (resolved) return { result: resolved }
    if (this.pushedFix) return { sha: this.pushedFix }
    // A continuation the agent had nothing to add to goes on with the commit the earlier run pushed, and so
    // does one resumed after an answer, which no longer carries the continuation it started as.
    const resumedOnBranch = this.c.resuming !== undefined && (await this.startedFromBranch())
    if ((this.c.continuation?.plain || resumedOnBranch) && (await this.hasNothingToCommit())) {
      return { sha: this.remoteHead }
    }
    const sha = await this.commitAndPush(this.firstMessage(), {
      builder: true,
      costUsd: first.costUsd,
      agentSummary: first.summary.slice(0, 4_000),
      sessionId: this.sessionId,
    })
    return { sha }
  }

  /**
   * The run a fixed integration branch queued (`merge_base` in ci-wait.ts): the factory merges the head of
   * that branch, as this run cloned it, into the work branch and pushes the merge. No agent runs, because a
   * clean merge asks for no decision; the checks and the review then read the merge as any work. Work that commit
   * already holds is integrated by it, with nothing pushed (#1804). A conflict, or a branch that already holds that
   * commit with work of its own, fails the run with the reason, for a person.
   */
  private async mergeBase(): Promise<string | RunResult> {
    const { branch, state } = this.c
    state.current = 'push'
    const base = `${integrationBranch(this.c.repo)} at ${this.baseSha.slice(0, 7)}`
    const merged = await this.integrateHead(this.baseSha, 1, { mergeBase: this.baseSha })
    if ('heldBy' in merged) return this.integratedByBase(merged.heldBy)
    if ('upToDate' in merged) {
      throw new StageFailure(
        `${branch} already holds ${base}, so merging it makes no commit for the required checks to run on again`,
      )
    }
    return merged.sha
  }

  /**
   * Whether the integration branch is brought into the work by rebasing the work onto it (#1611): a repository that
   * keeps the merge (`delivery: 'pull_request'`) merges the factory's pull requests with a rebase, which a merge
   * commit on the branch would refuse.
   */
  private get rebasesOntoBase(): boolean {
    return this.c.repo.delivery === 'pull_request'
  }

  /**
   * Brings `head`, a commit of the integration branch, into the work: a rebase or a merge, as the repository merges.
   * Work `head` already holds is neither (#1804): its answer is `heldBy`, and nothing is pushed.
   */
  private async integrateHead(
    head: string,
    attempt: number,
    detail: Record<string, unknown>,
  ): Promise<IntegratedHead> {
    if (await heldByBase(this.backend, this.git, head)) return { heldBy: head }
    return this.rebasesOntoBase
      ? this.rebaseHead(head, attempt, detail)
      : this.mergeHead(head, attempt, detail)
  }

  /**
   * Approved work the integration branch already holds at `head` (#1804), as a person's merge of the same change
   * left it: the base head is never pushed as the work branch. The task is integrated by `head`. In a repository
   * that keeps the merge its work branch goes and its issue is closed now, as for a merge of its pull request;
   * elsewhere the completion is left pending for `integrate-after-ci`, and the release train releases it and closes
   * its issue.
   */
  private async integratedByBase(head: string): Promise<RunResult> {
    const { deps, taskId, row, branch, state, api, token } = this.c
    state.current = 'done'
    const pullRequestOnly = this.c.repo.delivery === 'pull_request'
    const last = (await this.lastDone()) as Record<string, unknown> | undefined
    const sha = row.headSha ?? this.remoteHead ?? head
    const summary = `${integrationBranch(this.c.repo)} at ${head.slice(0, 7)} already holds this work, so nothing of its own was left to push: it is integrated by that commit.`
    const detail = {
      branch,
      ...heldByBaseDone({
        sha,
        mergedSha: head,
        pullRequestUrl: row.pullRequestUrl,
        attempts: Number(last?.attempts ?? 1) || 1,
        agentSummary: String(last?.agentSummary ?? summary),
        risk: last?.risk,
        pullRequestOnly,
      }),
      costUsd: this.cost,
    }
    await enterRunStage(deps.db, taskId, 'done', detail, {
      mergedSha: head,
      awaitingCiSha: null,
      integrationHeld: false,
    })
    if (pullRequestOnly) {
      const [event] = await deps.db
        .select({ id: stageEvent.id })
        .from(stageEvent)
        .where(and(eq(stageEvent.taskId, taskId), eq(stageEvent.stage, 'done')))
        .orderBy(desc(stageEvent.id))
        .limit(1)
      await closeKeptMerge(
        { db: deps.db, api },
        {
          repository: row.repository,
          issueNumber: row.issueNumber,
          token,
          eventId: event.id,
          detail,
          comment: `${summary} The repository keeps its own merge: the factory merged, promoted and tagged nothing.`,
        },
      )
    }
    return {
      status: 'done',
      branch,
      sha,
      pullRequestUrl: row.pullRequestUrl ?? '',
      summary,
    }
  }

  /**
   * Rebases the checked-out work onto `head`, a commit of the integration branch, and pushes it with the lease pinned
   * to the head the factory pushed last (`commitAndPush`). Replaying a commit that needs no judgement is the factory's
   * own git step; each commit that stops on a conflict that does goes to the merge agent (`resolveRebaseStop`). A result
   * with a merge commit, an unmerged file or a conflict marker is refused (`rebaseProblems`). A rebase the merge agent
   * resolved is remembered, so it is reviewed, as a resolved merge is.
   */
  private async rebaseHead(
    head: string,
    attempt: number,
    detail: Record<string, unknown>,
  ): Promise<IntegratedHead> {
    const { branch } = this.c
    const { git } = this
    const base = `${integrationBranch(this.c.repo)} at ${head.slice(0, 7)}`
    const dirty = (
      await must(this.backend, `git -C ${this.repoDir} status --porcelain`)
    ).stdout.trim()
    if (dirty !== '') {
      throw new StageFailure(
        `the checkout has uncommitted changes before rebasing onto ${head.slice(0, 7)}: ${dirty.split('\n').slice(0, 5).join(', ')}`,
      )
    }
    await this.writeIdentity()
    this.mergedHeads.push(head)
    const work = (await must(this.backend, `${git} rev-parse HEAD`)).stdout.trim()
    // The merge agent's pass can renew the session, which replaces the backend: each command reads the current one.
    const live = { execute: (command: string) => this.backend.execute(command) } as SandboxBackend
    const resolve: RebaseResolver = (stop) => this.resolveRebaseStop(head, work, stop, attempt)
    const rebased = await rebaseIntegration(live, git, head, resolve)
    if ('upToDate' in rebased) return rebased
    if ('conflicts' in rebased) {
      throw new StageFailure(
        `the rebase of ${branch} onto ${base} was not resolved: ${rebased.conflicts.join(', ')} still conflict`,
      )
    }
    const problems = await rebaseProblems(this.backend, git, { base: head })
    if (problems.length > 0) {
      throw new StageFailure(
        `the rebase of ${branch} onto ${base} was not resolved: ${problems.join('; ')}`,
      )
    }
    // Every work commit was dropped as already applied, or left the base's tree: the base holds the work (#1804).
    if (await heldByBase(this.backend, git, head)) return { heldBy: head }
    const message = `Rebase ${branch} onto ${base}`
    if (rebased.resolved.length === 0) {
      return {
        sha: await this.commitAndPush(message, { ...detail, rebased: true }),
        resolved: false,
      }
    }
    const merger = this.merger ?? this.builder
    const pushed = await this.commitAndPush(message, {
      ...detail,
      rebased: true,
      resolvedBy: merger.name,
      files: rebased.resolved.slice(0, 50),
    })
    this.resolvedMerge = pushed
    this.resolutionPaths = rebased.resolved
    return { sha: pushed, resolved: true }
  }

  /** The merge agent resolves the conflicts of one work commit a rebase onto `head` stopped on, staging them. */
  private async resolveRebaseStop(
    head: string,
    work: string,
    stop: { commit: string; files: string[] },
    attempt: number,
  ): Promise<void> {
    const { deps, taskId, issue, row, branch, state } = this.c
    const merger = this.merger ?? this.builder
    const timeoutMs = await this.agentTimeout()
    // Read after the agent's time is planned: a renewal there replaces the sandbox (#1213).
    const { backend } = this
    state.current = 'build'
    await enterRunStage(deps.db, taskId, 'build', {
      ...agentFacts(merger),
      attempt,
      merger: true,
      rebase: true,
      files: stop.files.slice(0, 50),
    })
    const result = await this.settle(merger, 'merger', attempt, (onEvent, live, selection) =>
      merger.run(backend, {
        onEvent,
        ...selection,
        live,
        cwd: this.repoDir,
        timeoutMs,
        prompt: withInstructions(
          this.instructions,
          'merger',
          mergerPrompt({
            repo: row.repository,
            issueNumber: row.issueNumber,
            title: issue.title,
            body: issue.body,
            branch,
            integration: integrationBranch(this.c.repo),
            workSha: work,
            baseSha: head,
            files: stop.files,
            knowledgeDir: this.feed?.dir,
            rebase: { commit: stop.commit },
          }),
        ),
      }),
    )
    if (!result.ok) {
      throw new StageFailure(`the merge agent did not finish the conflicts: ${result.summary}`)
    }
    // The merge agent's pass could have written the identity file: the replayed commits take the factory's own.
    await this.writeIdentity()
  }

  /**
   * Merges `head`, a commit of the integration branch, into the checked-out work and pushes the merge commit. A
   * clean merge is the factory's own git step. A conflict goes to the merge agent (`resolveConflicts`), never to
   * the builder (#227).
   */
  private async mergeHead(
    head: string,
    attempt: number,
    detail: Record<string, unknown>,
  ): Promise<IntegratedHead> {
    const { backend, git } = this
    const message = `Merge ${integrationBranch(this.c.repo)} at ${head.slice(0, 7)} into ${this.c.branch}`
    // The merge commit takes everything uncommitted with it, so a leftover would enter it unreviewed (#868).
    const dirty = (await must(backend, `git -C ${this.repoDir} status --porcelain`)).stdout.trim()
    if (dirty !== '') {
      throw new StageFailure(
        `the checkout has uncommitted changes before merging ${head.slice(0, 7)}: ${dirty.split('\n').slice(0, 5).join(', ')}`,
      )
    }
    await this.writeIdentity()
    this.mergedHeads.push(head)
    const merged = await mergeIntegration(backend, git, head)
    if ('upToDate' in merged) return merged
    if ('merged' in merged) {
      // A merge that leaves the base's tree adds nothing of the work's own (#1804).
      if (await heldByBase(backend, git, head)) return { heldBy: head }
      return { sha: await this.commitAndPush(message, detail), resolved: false }
    }
    const sha = await this.resolveConflicts(head, merged.conflicts, message, attempt, detail)
    return { sha, resolved: true }
  }

  /**
   * The merge agent resolves the conflicts of merging `head` into the work, which git left in place for it. The
   * factory makes the merge commit when the agent only staged, then refuses a result with an unmerged file, a
   * conflict marker or parents other than the work and `head` (`resolutionProblems`), naming the file. The merge
   * is pushed and remembered, so the review that follows reads only the resolution.
   */
  private async resolveConflicts(
    head: string,
    files: string[],
    message: string,
    attempt: number,
    detail: Record<string, unknown>,
  ): Promise<string> {
    const { deps, taskId, issue, row, branch, state } = this.c
    const { git } = this
    const merger = this.merger ?? this.builder
    const work = (await must(this.backend, `${git} rev-parse HEAD`)).stdout.trim()
    // mergeIntegration aborted its merge to leave the branch as it was; the agent gets the conflicts in place.
    const again = await this.backend.execute(`${git} merge --no-edit ${head}`)
    // The base moved back, or git found no conflict this time: there is nothing for the agent to resolve.
    if (again.exitCode === 0) return this.commitAndPush(message, detail)
    const timeoutMs = await this.agentTimeout()
    // Read after the agent's time is planned: a renewal there replaces the sandbox, and the one before it is
    // stopped, so E2B answers a command sent to it with `The sandbox was not found` (#1213).
    const { backend } = this
    state.current = 'build'
    await enterRunStage(deps.db, taskId, 'build', {
      ...agentFacts(merger),
      attempt,
      merger: true,
      files: files.slice(0, 50),
    })
    const result = await this.settle(merger, 'merger', attempt, (onEvent, live, selection) =>
      merger.run(backend, {
        onEvent,
        ...selection,
        live,
        cwd: this.repoDir,
        timeoutMs,
        prompt: withInstructions(
          this.instructions,
          'merger',
          mergerPrompt({
            repo: row.repository,
            issueNumber: row.issueNumber,
            title: issue.title,
            body: issue.body,
            branch,
            integration: integrationBranch(this.c.repo),
            workSha: work,
            baseSha: head,
            files,
            knowledgeDir: this.feed?.dir,
          }),
        ),
      }),
    )
    if (!result.ok) {
      throw new StageFailure(`the merge agent did not finish the conflicts: ${result.summary}`)
    }
    const merging = await backend.execute(`${git} rev-parse -q --verify MERGE_HEAD`)
    const left = (await must(backend, `${git} diff --name-only --diff-filter=U`)).stdout.trim()
    if (merging.exitCode === 0 && left === '') {
      // The merge agent's pass could have written the identity file: the factory's commit takes its own.
      await this.writeIdentity()
      await must(backend, `${git} commit --no-edit`)
    }
    const problems = await resolutionProblems(backend, git, { work, base: head })
    if (problems.length > 0) {
      throw new StageFailure(
        `the merge of ${integrationBranch(this.c.repo)} at ${head.slice(0, 7)} was not resolved: ${problems.join('; ')}`,
      )
    }
    const pushed = await this.commitAndPush(message, {
      ...detail,
      resolvedBy: merger.name,
      files: files.slice(0, 50),
    })
    this.resolvedMerge = pushed
    this.resolutionPaths = await this.resolvedPaths(files)
    return pushed
  }

  /** The conflicted `files` and every file the checked-out merge commit leaves unlike each of its parents. */
  private async resolvedPaths(files: string[]): Promise<string[]> {
    const { stdout } = await must(
      this.backend,
      `${this.git} diff-tree -r -c --no-commit-id --name-only HEAD`,
    )
    const edited = stdout.split('\n').map((line) => line.trim())
    return [...new Set([...files, ...edited])].filter((path) => path !== '')
  }

  /** The hold of approved work over `paths` in this task's repository (#139), or nothing. */
  private heldOver(paths: string[]): Held | undefined {
    const { row, deps } = this.c
    const evaluated = heldForEvaluation(row.repository, paths, deps.ownRepository)
    const reviewed = heldForReview(row.repository, paths, deps.ownRepository, this.gateScripts)
    const held = heldFor(evaluated, reviewed)
    if (held && evaluated.length && !reviewed.length && deps.evaluationMode !== 'off') {
      return {
        ...held,
        trial: true,
        configuration: evaluated,
        reason: `${HELD_FOR_A_PERSON}: review the trial evaluation of ${evaluated.join(', ')} and merge the draft yourself`,
      }
    }
    return held
  }

  /** The stored results of the checks on `sha`. */
  private async checksAt(sha: string) {
    return (await this.checkRuns()).filter((r) => r.sha === sha)
  }

  /**
   * Before the approved work is integrated (#227): the head of the integration branch is fetched and, when the
   * work does not hold it, merged into the work and pushed, and the checks run on the merge commit. A clean merge
   * is the factory's own and keeps the approval; a conflict goes to the merge agent and only its resolution is
   * reviewed. A disagreement with security goes to the owner. Other rejections fail the run. The repository's
   * integration checks then run on the result, merged or not. Answers the commit to integrate or the handoff.
   * A check that fails on the merge and on the fetched head is the base's (`BaseRed`). Any other fails the run.
   */
  private async mergedBeforeIntegration(sha: string, attempt: number): Promise<string | RunResult> {
    const { backend } = this
    const extra = this.c.repo.integrationChecks ?? []
    await fetchIntegration(backend, this.repoDir, this.integrationRemote)
    const head = (await must(backend, `git -C ${this.repoDir} rev-parse FETCH_HEAD`)).stdout.trim()
    this.integrationHead = head
    const held = await backend.execute(
      `git -C ${this.repoDir} merge-base --is-ancestor ${head} ${sha}`,
    )
    let target = sha
    if (held.exitCode !== 0) {
      const merged = await this.integrateHead(head, attempt, {
        mergeBeforeIntegration: true,
        base: head,
      })
      if ('heldBy' in merged) return this.integratedByBase(merged.heldBy)
      if ('upToDate' in merged) return sha
      target = merged.sha
      const checked = await this.verify(target, attempt, { publish: true })
      if (!checked.verdict.open) {
        await this.refuseMerged(failingChecks(checked.results), head, target)
      }
      if (merged.resolved) {
        const handed = await this.approveResolution(target, attempt, checked.here)
        if (handed) return handed
      } else await this.keepApprovalForMerge(sha, target, head)
    }
    if (extra.length === 0) return target
    this.c.state.current = 'verify'
    await this.roomFor('the integration checks', this.checkMs)
    // A new session is a new sandbox, so the backend is read again.
    const results = await runChecks(this.backend, this.repoDir, extra, this.checkMs, {
      fullFailureOutput: true,
    })
    for (const check of results) {
      await storeEvidence(this.c.deps.db, this.c.taskId, target, check)
    }
    const failed = failingChecks(results)
    if (failed.length > 0) await this.refuseMerged(failed, head, target)
    return target
  }

  /** A resolution rejection fails the run unless the owner must settle opposing requests. */
  private async approveResolution(
    mergeSha: string,
    attempt: number,
    here: StoredCheck[],
  ): Promise<RunResult | undefined> {
    const outcome = await this.review(mergeSha, attempt)
    if (outcome.verdict === 'approve') return
    const disagreement = this.securityHistory.disagreement(outcome)
    if (disagreement)
      return this.handOver(mergeSha, attempt, here, outcome, [], reviewDisagreement(disagreement))
    const found = outcome.findings.map((f) => f.issue).join('; ')
    throw new StageFailure(
      `the review of the conflict resolution in ${mergeSha.slice(0, 7)} did not approve: ${outcome.summary}${found ? ` (${found.slice(0, 700)})` : ''}`,
    )
  }

  /**
   * A clean merge of the integration branch is checked, not reviewed again: the approval of `approved` holds for
   * the merge commit and is recorded for it, as `approvalKept` does for a merge a run made, so the history shows
   * what the commit that is integrated was approved by.
   */
  private async keepApprovalForMerge(approved: string, merge: string, head: string): Promise<void> {
    const { deps, taskId } = this.c
    const [last] = await deps.db
      .select()
      .from(reviewTable)
      .where(and(eq(reviewTable.taskId, taskId), notLike(reviewTable.reviewer, `${LENS_PREFIX}%`)))
      .orderBy(desc(reviewTable.id))
      .limit(1)
    if (!last) return
    await deps.db.insert(reviewTable).values({
      taskId,
      round: last.round,
      sha: merge,
      reviewer: last.reviewer,
      verdict: 'approve',
      summary: `The approval of ${approved.slice(0, 7)} holds: ${this.rebasesOntoBase ? 'rebasing onto' : 'merging'} ${integrationBranch(this.c.repo)} at ${head.slice(0, 7)} was clean and the checks passed on the merge. ${last.summary}`,
      findings: last.findings as Finding[],
    })
  }

  /** The checks failed on the work merged with the integration branch: the base's, or the run's failure. */
  private async refuseMerged(failed: CheckResult[], head: string, sha: string): Promise<never> {
    const red = await this.baseProbe.red(
      this.backend,
      {
        repoDir: this.repoDir,
        baseSha: head,
        checks: [...this.checks, ...(this.c.repo.integrationChecks ?? [])],
        timeoutMs: this.timeouts.checkMs ?? DEFAULT_CHECK_MS,
      },
      failed,
    )
    if (red) throw new BaseRed(red, head, integrationBranch(this.c.repo))
    const names = failed.map((r) => `"${r.name}"`).join(', ')
    throw new StageFailure(
      `${names} failed on the work merged with ${integrationBranch(this.c.repo)} at ${head.slice(0, 7)} (${sha.slice(0, 7)})`,
    )
  }

  /**
   * The merge of the integration branch a conflict send-back asks for, made with no agent when git can make
   * it (or every conflict only kept both sides' additions). Answers the pushed commit, or nothing when the
   * agent has to do it: a conflict that needs judgement leaves the branch as it was. Work the integration branch
   * already holds is integrated by its head, with nothing pushed (#1804): the answer is the run's result.
   */
  private async mergeWithoutAgent(): Promise<string | RunResult | undefined> {
    const { branch } = this.c
    if (!this.c.continuation?.feedback?.startsWith(CONFLICT_NOTE_OPENING)) return undefined
    // A repository that keeps the merge gets the work rebased, never a merge commit (#1611); a conflict that
    // needs judgement goes to the merge agent, commit by commit, since the builder would merge.
    if (this.rebasesOntoBase) {
      const rebased = await this.integrateHead(this.baseSha, 1, { mergeBase: this.baseSha })
      if ('heldBy' in rebased) return this.integratedByBase(rebased.heldBy)
      return 'upToDate' in rebased ? undefined : rebased.sha
    }
    if (await heldByBase(this.backend, this.git, this.baseSha)) {
      return this.integratedByBase(this.baseSha)
    }
    await this.writeIdentity()
    const merged = await mergeIntegration(this.backend, this.git, this.baseSha)
    if (!('merged' in merged)) return undefined
    if (await heldByBase(this.backend, this.git, this.baseSha)) {
      return this.integratedByBase(this.baseSha)
    }
    const base = `${integrationBranch(this.c.repo)} at ${this.baseSha.slice(0, 7)}`
    return this.commitAndPush(`Merge ${base} into ${branch}`, { mergeBase: this.baseSha })
  }

  /** Throws `BaseRed` when the checks the work failed fail on the integration branch too (#219). */
  private async refuseRedBase(failed: CheckResult[]): Promise<void> {
    this.c.state.current = 'verify'
    const red = await this.baseProbe.red(
      this.backend,
      {
        repoDir: this.repoDir,
        baseSha: this.baseSha,
        checks: this.checks,
        timeoutMs: this.timeouts.checkMs ?? DEFAULT_CHECK_MS,
      },
      failed,
    )
    if (!red) return
    const base = integrationBranch(this.c.repo)
    const draft = await this.draftAfterAnswer(base)
    throw new BaseRed(red, this.baseSha, base, draft)
  }

  /** Show the pushed answer while the base is red. Only the usual verified, approved retry may integrate it. */
  private async draftAfterAnswer(base: string): Promise<string | undefined> {
    const { api, branch, deps, resuming, row, taskId, token } = this.c
    if (!resuming || !this.remoteHead || this.remoteHead === this.baseSha) {
      return undefined
    }
    await deps.db.transaction((tx) => refuseUnlessRunMayRecord(tx as never, taskId))
    try {
      // A recorded URL may belong to a closed pull request. Resolve the branch and base on GitHub.
      for (let attempt = 0; attempt < 2; attempt++) {
        const pull = await api.openPullRequest(row.repository, token, {
          head: branch,
          base,
          title: this.title,
          draft: true,
          body: `Work for #${row.issueNumber} after the owner's answer. Opened as a draft because verification also failed on the base at ${this.baseSha.slice(0, 7)}.`,
        })
        const mismatch = pullRequestMismatch(pull, { repository: row.repository, base })
        if (mismatch) throw new Error(mismatch)
        const held = await this.holdForPerson(pull.url)
        if (held?.state === 'open' && !held.merged && held.baseRef === base) return held.url
        // It closed, disappeared or changed base between lookup and hold. Resolve the branch once more.
      }
      throw new Error('the pull request was no longer open when holding the answered work')
    } catch (error) {
      // A refusal to publish the draft must not replace the base failure or lose its retry.
      console.log(
        JSON.stringify({ event: 'answer_draft_failed', taskId, error: errorMessage(error) }),
      )
      return undefined
    }
  }

  /**
   * Sends the work back to the builder's own session with what was wrong, and pushes the fix. Answers the new
   * head, or nothing when the builder changed nothing: that is its answer, with the reason in its summary, and
   * the loop decides what follows (#214).
   */
  private async rework(
    attempt: number,
    findings: Finding[],
    failed: CheckResult[],
    reviewedSha?: string,
  ): Promise<string | undefined> {
    const { deps, taskId, state } = this.c
    const timeoutMs = await this.agentTimeout()
    state.current = 'build'
    await enterRunStage(deps.db, taskId, 'build', {
      ...agentFacts(this.builder),
      attempt,
      rework: true,
    })
    const result = await this.settle(this.builder, 'builder', attempt, (onEvent, live, selection) =>
      this.builder.resume!(this.backend, this.sessionId!, {
        onEvent,
        ...selection,
        live,
        cwd: this.repoDir,
        timeoutMs,
        role: 'builder',
        prompt: withInstructions(
          this.instructions,
          'builder',
          reworkPrompt({
            ownerRequest: this.requestedChange,
            findings,
            failedChecks: failed,
            checks: this.checks,
            ...(reviewedSha ? { reviewedSha } : {}),
            ...(reviewedSha && this.reviewedFrom ? { changeBase: this.reviewedFrom } : {}),
          }),
        ),
      }),
    )
    if (!result.ok) await this.failUnfinished(result, 'the agent did not finish the rework')
    this.sessionId = result.sessionId ?? this.sessionId
    await this.askIfAsked(result.summary, attempt)
    this.summary = result.summary
    if (findings.length > 0) this.reviewAnswer = result.summary
    if (await this.hasNothingToCommit()) return undefined
    return this.commitAndPush(`${this.title}: address feedback (attempt ${attempt})`, {
      attempt,
      rework: true,
      builder: true,
      costUsd: result.costUsd,
    })
  }

  /**
   * Runs the repository's fix commands on the checkout, which is at `sha` and clean, and, when they changed
   * files, commits and pushes that change as its own commit, with `detail` and their outcomes on the push.
   * A fix that fails changes nothing; the checks that follow decide. A commit the fixes already ran on or
   * made is not fixed again.
   */
  private async applyFixes(sha: string, detail: Record<string, unknown>): Promise<FixedRound> {
    if (this.fixes.length === 0 || sha === this.fixedHead) return { sha, outcomes: [] }
    const { outcomes, changed } = await runFixes(
      this.backend,
      this.repoDir,
      this.fixes,
      this.timeouts.checkMs ?? DEFAULT_CHECK_MS,
    )
    const fixed: FixedRound = changed
      ? {
          sha: await this.commitAndPush(FIX_COMMIT_MESSAGE, { ...detail, fixes: outcomes }),
          outcomes,
          fixedFrom: sha,
        }
      : { sha, outcomes }
    this.fixedHead = fixed.sha
    return fixed
  }

  /**
   * Runs the checks on the pushed commit and nothing else, stores each result, and publishes what they
   * add up to as a check run on the commit.
   */
  private async verify(
    sha: string,
    attempt: number,
    options: { publish: boolean; fixed?: FixedRound } = { publish: true },
  ): Promise<Checked> {
    const { deps, taskId, row, api, state } = this.c
    const { db } = deps
    state.current = 'verify'
    await this.roomFor('the checks', this.checkMs)
    this.headChecks = await checksForHead(this.backend, {
      repoDir: this.repoDir,
      baseSha: this.baseSha,
      headSha: sha,
      checks: this.configuredChecks,
    })
    await enterRunStage(
      db,
      taskId,
      'verify',
      {
        sha,
        attempt,
        checks: this.checks.map((c) => c.name),
        ...fixDetail(options.fixed),
      },
      { headSha: sha },
    )
    const head = (await must(this.backend, `git -C ${this.repoDir} rev-parse HEAD`)).stdout.trim()
    const dirty = (
      await must(this.backend, `git -C ${this.repoDir} status --porcelain`)
    ).stdout.trim()
    if (head !== sha || dirty !== '') {
      throw new StageFailure(`the checkout is not the pushed commit ${sha.slice(0, 7)}`)
    }
    // The checks judge the commit, not what the agent left in ignored files: a builder that installed with
    // --ignore-scripts left a node_modules without its native binaries, and the install check took it as done.
    await must(this.backend, `git -C ${this.repoDir} clean -fdxq`)
    await uploadChangesetCheck(this.backend, this.checks)
    // A check that writes (an install that rewrites the lockfile, a formatter, a snapshot) must not leave it for
    // the next commit, which would carry content nobody reviewed under an approval for other content (#868).
    const results = await runChecks(this.backend, this.repoDir, this.checks, this.checkMs, {
      fullFailureOutput: true,
    }).finally(() => this.restoreVerified(sha))
    for (const check of results) await storeEvidence(db, taskId, sha, check)
    const rows = await this.checkRuns()
    const verdict = gate({ headSha: sha, required: this.checks.map((c) => c.name), evidence: rows })
    const here = rows.filter((r) => r.sha === sha)
    // A commit of the integration branch that the run did not make gets no check run of the factory.
    if (!options.publish) return { results, here, verdict }
    await api.createCheckRun(row.repository, this.c.token, {
      name: 'loopfactory/verify',
      headSha: sha,
      conclusion: verdict.open ? 'success' : 'failure',
      title: verdict.open ? 'All checks passed' : 'Checks did not pass',
      summary: checkSummary(here),
    })
    return { results, here, verdict }
  }

  /**
   * Puts the checkout back at the verified commit: tracked files as `sha` has them, and untracked files git does
   * not ignore removed. What git ignores (the dependencies the checks installed) stays.
   */
  private async restoreVerified(sha: string): Promise<void> {
    await must(this.backend, `git -C ${this.repoDir} reset -q --hard ${sha}`)
    await must(this.backend, `git -C ${this.repoDir} clean -fdq`)
  }

  /** Every result of the factory's checks on this task, oldest first. */
  private checkRuns() {
    const { deps, taskId } = this.c
    return deps.db
      .select()
      .from(evidence)
      .where(eq(evidence.taskId, taskId))
      .orderBy(asc(evidence.id))
  }

  /** Has the reviewer read the commit, adds the facts about the diff, and records the outcome. */
  private async review(sha: string, attempt: number): Promise<ReviewVerdict> {
    const { deps, taskId, row, issue, branch, state } = this.c
    state.current = 'review'
    await this.roomFor('the review', this.reviewMs)
    let reviewerReason = await this.chooseReviewer()
    const stage = () => ({ sha, attempt, ...reviewerFacts(this.reviewer) })
    await enterRunStage(deps.db, taskId, 'review', {
      ...(reviewerReason ? { reviewerReason } : {}),
      ...stage(),
    })
    // The integration branch as it is now: a merge of it into the work is not the work's change (#348).
    const base = await reviewBase(this.backend, this.repoDir, {
      ...this.integrationRemote,
      baseSha: this.baseSha,
    })
    this.reviewedFrom = base
    const { guards, unplanned, required, touched, size, gateScripts } = await diffFacts(
      this.backend,
      this.repoDir,
      {
        baseSha: base,
        plan: this.plan,
        issue,
        checkRuns: await this.checkRuns(),
        waivers: guardWaivers(this.c.clarifications),
      },
    )
    this.risk = this.assess(sha, { touched, size, unplanned })
    // A resolved conflict is reviewed alone: its tests were proven with the work. The proof runs in a checkout of its
    // own while the reviewer reads this one, and is joined before the verdict is read (#716).
    // Finish the catalog read before starting the proof, so both passes can start together.
    const config = await this.skillConfig(this.reviewer)
    const proving = this.resolvedMerge ? Promise.resolve(undefined) : this.provesTests(sha)
    const pass = await alongside(proving, () => {
      const review: PassCall = (onEvent, live, selection) =>
        this.reviewer.run(this.backend, {
          onEvent,
          ...selection,
          live,
          cwd: this.repoDir,
          timeoutMs: this.timeouts.reviewMs ?? DEFAULT_REVIEW_MS,
          role: 'reviewer',
          prompt: withInstructions(
            this.instructions,
            'reviewer',
            this.resolvedMerge
              ? resolutionReviewPrompt({
                  securityHistory: this.securityHistory.prompt(),
                  repo: row.repository,
                  issueNumber: row.issueNumber,
                  title: issue.title,
                  branch,
                  mergeSha: this.resolvedMerge,
                  knowledgeDir: this.feed?.dir,
                  risk: this.risk,
                })
              : reviewPrompt({
                  ownerRequest: this.requestedChange,
                  securityHistory: this.securityHistory.prompt(),
                  repo: row.repository,
                  issueNumber: row.issueNumber,
                  title: issue.title,
                  body: issue.body,
                  branch,
                  baseSha: base,
                  knowledgeDir: this.feed?.dir,
                  required,
                  risk: this.risk,
                  ...(this.earlier ? { earlier: this.earlier } : {}),
                  builderSummary: this.reviewAnswer ?? this.summary,
                  ...(this.plan
                    ? {
                        plan: this.renderedPlan,
                        unplanned,
                        acceptance: this.plan.acceptance ?? [],
                      }
                    : {}),
                }),
          ),
        })
      return this.reviewerPass(attempt, stage, review, config)
    })
    const result = pass.result
    reviewerReason = pass.reason ?? reviewerReason
    const proved = addsProofFinding(this.testProofMode(), await proving)
    this.touched = touched
    this.gateScripts = gateScripts
    this.changeFacts = { ...size, sha }
    // The reviewer reads and does not write. If it wrote anyway, none of it counts.
    await must(this.backend, `git -C ${this.repoDir} reset --hard ${sha}`)
    await must(this.backend, `git -C ${this.repoDir} clean -fd`)

    const read: ReviewVerdict = result.ok
      ? requireTestRun(
          withAcceptance(
            parseVerdict(result.summary),
            this.resolvedMerge ? undefined : this.plan?.acceptance,
            result.summary,
          ),
          this.resolvedMerge ? undefined : this.risk,
        )
      : { verdict: 'invalid', summary: `the reviewer failed: ${result.summary}`, findings: [] }
    // A fact about the diff that an agent could bend outranks an approval.
    const blocked =
      read.verdict === 'approve' && [...guards, ...proved].some((g) => g.severity !== 'minor')
    // A file outside the plan is on record; whether it was needed is the reviewer's call.
    const outside: Finding[] = unplanned.map((file) => ({
      severity: 'minor',
      file,
      issue: OUTSIDE_THE_PLAN,
    }))
    const merged: ReviewVerdict = {
      verdict: blocked ? 'changes' : read.verdict,
      summary: read.summary,
      findings: [...guards, ...outside, ...proved, ...read.findings],
      ...(read.tests ? { tests: read.tests } : {}),
    }
    await deps.db.insert(reviewTable).values({
      taskId,
      round: attempt,
      sha,
      reviewer: this.reviewer.name,
      verdict: merged.verdict,
      summary: reviewerReason ? `${merged.summary}\n\n${reviewerReason}` : merged.summary,
      findings: merged.findings,
    })
    this.codeHistory.record(merged)
    this.earlier = merged.verdict === 'changes' ? { sha, findings: merged.findings } : undefined
    return merged
  }

  private testProofMode() {
    return testProofModeFromEnv(process.env)
  }

  /**
   * Runs the tests the head adds on the commit the run started from and records what that proved, once per head
   * (#550). Nothing in `off`. The result is stored, so a resumed run does not repeat it either.
   */
  private provesTests(sha: string): Promise<TestProof | undefined> {
    const mode = this.testProofMode()
    const { deps, taskId } = this.c
    const where = (at: string) => and(eq(testProof.taskId, taskId), eq(testProof.sha, at))
    return provedOnce(
      {
        mode,
        sha,
        known: this.proofs,
        store: {
          load: async (at) => {
            const [stored] = await deps.db.select().from(testProof).where(where(at))
            return stored
              ? {
                  outcome: stored.outcome as TestProof['outcome'],
                  files: stored.files,
                  ...(stored.detail ? { detail: stored.detail } : {}),
                  ...(stored.method ? { method: stored.method as ProofMethod } : {}),
                }
              : undefined
          },
          save: async (at, proof) => {
            await deps.db
              .insert(testProof)
              .values({
                taskId,
                sha: at,
                outcome: proof.outcome,
                detail: proof.detail ?? null,
                files: proof.files,
                mode,
                method: proof.method ?? null,
              })
              .onConflictDoNothing()
          },
        },
      },
      () =>
        proveTests(this.backend, {
          repoDir: this.repoDir,
          baseSha: this.baseSha,
          headSha: sha,
          checks: this.checks,
          timeoutMs: this.timeouts.checkMs ?? DEFAULT_CHECK_MS,
        }),
    )
  }

  /** The risk of the change on `sha` from the facts of its diff and the owner's patterns (#470). */
  private assess(
    sha: string,
    facts: { touched: string[]; size: ChangeSize; unplanned: string[] },
  ): RiskAssessment {
    const assessed = assessmentFor(
      sha,
      assessRisk({
        paths: facts.touched,
        lines: facts.size.added + facts.size.removed,
        files: facts.size.files,
        labels: this.c.issue.labels,
        unplanned: facts.unplanned,
        patterns: this.c.repo.riskPatterns,
      }),
    )
    this.risks.set(sha, assessed)
    return assessed
  }

  /** Whether this run only merges the integration branch into the work: no agent was asked to change it. */
  private mergesOnly(): boolean {
    const continuation = this.c.continuation
    return (
      continuation?.mergeBase === true ||
      continuation?.feedback?.startsWith(CONFLICT_NOTE_OPENING) === true
    )
  }

  /**
   * The approval a merge of the integration branch keeps (#349). When this run only merged that branch into
   * work a review approved, and the task's patch on `sha` is the patch the review approved, that review still
   * reads what `sha` changes: it is recorded again for `sha` and no reviewer is asked. A blocking fact about the
   * diff, a later review that asked for changes, or a patch the merge changed, and the merge is reviewed as any
   * work.
   */
  private async approvalKept(sha: string, attempt: number): Promise<ReviewVerdict | undefined> {
    if (!this.mergesOnly()) return undefined
    // A conflict the merge agent resolved is reviewed, whatever the patch says: the resolution is new work (#227).
    if (this.resolvedMerge === sha) return undefined
    const { deps, taskId } = this.c
    const [last] = await deps.db
      .select()
      .from(reviewTable)
      .where(and(eq(reviewTable.taskId, taskId), notLike(reviewTable.reviewer, `${LENS_PREFIX}%`)))
      .orderBy(desc(reviewTable.id))
      .limit(1)
    if (last?.verdict !== 'approve' || last.sha === sha) return undefined
    const same = await samePatch(this.backend, this.repoDir, {
      ...this.integrationRemote,
      approved: last.sha,
      head: sha,
    })
    if (!same) return undefined
    const base = await reviewBase(this.backend, this.repoDir, {
      ...this.integrationRemote,
      baseSha: this.baseSha,
    })
    // The checks of this task too, as `review` passes them, so the kept commit is rated as a reviewed one is.
    const { guards, touched, size, unplanned, gateScripts } = await diffFacts(
      this.backend,
      this.repoDir,
      {
        baseSha: base,
        plan: this.plan,
        issue: this.c.issue,
        checkRuns: await this.checkRuns(),
        waivers: guardWaivers(this.c.clarifications),
      },
    )
    if (guards.some((g) => g.severity !== 'minor')) return undefined
    this.touched = touched
    this.gateScripts = gateScripts
    this.changeFacts = { ...size, sha }
    this.risk = this.assess(sha, { touched, size, unplanned })
    this.c.state.current = 'review'
    await enterRunStage(deps.db, taskId, 'review', { sha, attempt, approvalOf: last.sha })
    const kept: ReviewVerdict = {
      verdict: 'approve',
      summary: `The approval of ${last.sha.slice(0, 7)} holds: merging ${integrationBranch(this.c.repo)} left the task's patch as it was. ${last.summary}`,
      findings: last.findings as Finding[],
    }
    await deps.db.insert(reviewTable).values({
      taskId,
      round: attempt,
      sha,
      reviewer: last.reviewer,
      verdict: 'approve',
      summary: kept.summary,
      findings: kept.findings,
    })
    this.codeHistory.record(kept)
    return kept
  }

  private deliver(sha: string, pullRequestUrl: string, attempts: number): Promise<Handed> {
    const { deps, taskId, row, issue, api } = this.c
    return deliverPreRelease(
      { db: deps.db, api },
      {
        taskId,
        repository: row.repository,
        token: this.c.token,
        issueNumber: row.issueNumber,
        item: itemRef(row),
        title: issue.title,
        sha,
        pullRequestUrl,
        attempts,
        costUsd: this.cost,
        agentSummary: this.summary,
      },
    )
  }

  /**
   * The work was approved: the run ends by moving the task to `merge`, with all the pull request and the
   * delivery need, and the `merge-task` job opens the pull request and integrates it (`factory/merge-task.ts`).
   * A change the factory never integrates on its own goes to a person instead, and a pull request a person
   * closed is settled here, while the run still has its branch.
   */
  private async approved(
    sha: string,
    attempt: number,
    here: StoredCheck[],
    outcome: ReviewVerdict,
  ): Promise<RunResult | Reworked> {
    const { taskId, branch, state } = this.c
    const secured = await this.secured(sha, attempt, here)
    if (secured) return secured
    const lensed = await this.lensed(sha, attempt)
    if (lensed) return lensed
    const held = this.heldOver(this.touched)
    if (held) return this.handOver(sha, attempt, here, outcome, [], held)
    const empty = await this.reopenedOrEmpty(sha)
    if (empty) return empty
    const merged = await this.mergedBeforeIntegration(sha, attempt)
    if (typeof merged !== 'string') return merged
    if (merged !== sha) {
      here = await this.checksAt(merged)
      sha = merged
    }
    // What the merge agent wrote is held like the work (#867): the review of the resolution refreshed the facts.
    const resolved =
      this.resolvedMerge === sha && this.heldOver([...this.touched, ...this.resolutionPaths])
    if (resolved) return this.handOver(sha, attempt, here, outcome, [], resolved)
    if (await this.nothingAhead(sha)) return this.approvedNoChange(sha)
    if (await this.noNetChange(sha)) {
      // Commits that cancel each other are no work (#1572): the run ends as one that changed nothing.
      const head = (this.integrationHead ?? '').slice(0, 7)
      throw new StageFailure(
        `${NO_CHANGE}: ${branch} has commits beyond ${integrationBranch(this.c.repo)} at ${head} but no net change against it, so there is no pull request to open${
          this.summary ? `. The agent said: ${oneLine(this.summary).slice(0, 700)}` : ''
        }`,
      )
    }
    if (await this.needsApproval()) {
      return this.handOver(sha, attempt, here, outcome, [], {
        cause: 'owner_approval',
        headline: 'The issue asks for owner approval',
        reason:
          'the issue has the needs-approval label, so the factory does not merge this pull request on its own. Approving the commit in the panel takes it to the integration branch; it releases nothing',
      })
    }
    state.current = 'merge'
    await enterMerge(taskId, await this.mergeDetail(sha, attempt, here, outcome))
    return { status: 'merging', branch, sha, summary: this.summary }
  }

  /** Whether the issue asks for owner approval. Labels can change while the builder works, so the current issue decides. */
  private async needsApproval(): Promise<boolean> {
    const { row } = this.c
    const readIssue = this.c.deps.fetchIssue ?? fetchIssue
    const issue = await readIssue(row.repository, row.issueNumber, this.c.token)
    const labels = issueLabels.safeParse(issue.labels)
    if (!labels.success) throw new StageFailure('Could not confirm the issue labels before merging')
    return labels.data.includes(NEEDS_APPROVAL)
  }

  /** What approved work at `sha` enters `merge` with: all the pull request and the delivery need. */
  private async mergeDetail(
    sha: string,
    attempt: number,
    here: StoredCheck[],
    outcome: ReviewVerdict,
  ): Promise<MergeDetail> {
    const { row, branch } = this.c
    const body: PullRequestBodyInput = {
      issueNumber: row.issueNumber,
      item: itemLink(row),
      sha,
      rows: here,
      agentSummary: this.summary,
      review: { reviewer: this.reviewer.name, builder: this.builder.name, attempt, outcome },
      lensNotes: this.lensNotes,
      plan: this.renderedPlan,
      repository: row.repository,
      artifacts: await this.artifactLinksAt(sha),
      taskId: this.c.taskId,
      ...(this.changeFacts ? { change: this.changeFacts } : {}),
      ...(this.risk ? { risk: this.risk } : {}),
    }
    return {
      branch,
      sha,
      attempts: attempt,
      costUsd: this.cost,
      agentSummary: this.summary,
      reviewer: this.reviewer.name,
      title: this.title,
      issueTitle: this.c.issue.title,
      pullRequestBody: pullRequestBody(body),
      minimalPullRequestBody: minimalPullRequestBody(body),
      reviewRecord: reviewRecord({
        reviewer: this.reviewer.name,
        builder: this.builder.name,
        attempt,
        outcome,
      }),
      ...(this.changeFacts ? { change: this.changeFacts } : {}),
      ...(this.risk ? { risk: this.risk } : {}),
    }
  }

  /**
   * Whether `sha` holds no commit beyond the integration head `mergedBeforeIntegration` fetched: GitHub refuses a
   * pull request between them (#1230). Only git's own answer counts: an ancestor is nothing ahead, a commit that is
   * not one has work, and anything else (a missing commit, a failing git) fails the run rather than read as empty.
   */
  private async nothingAhead(sha: string): Promise<boolean> {
    const head = this.integrationHead
    if (!head) return false
    const ancestor = await this.backend.execute(
      `git -C ${this.repoDir} merge-base --is-ancestor ${sha} ${head}`,
    )
    if (ancestor.exitCode === 0) return true
    if (ancestor.exitCode === 1) return false
    const said = (ancestor.stderr || ancestor.stdout).trim().slice(-500)
    throw new StageFailure(
      `could not tell whether ${sha.slice(0, 7)} has commits beyond ${integrationBranch(this.c.repo)} at ${head.slice(0, 7)}: git exited ${ancestor.exitCode}: ${said}`,
    )
  }

  /**
   * Whether `sha` has the same tree as the integration head `mergedBeforeIntegration` fetched (#1572): commits that
   * add and then remove the same files are ahead of it and change nothing. That head is merged into `sha` by then,
   * so comparing the two trees is the net change of the work. As in `nothingAhead`, only git's own answer counts.
   */
  private async noNetChange(sha: string): Promise<boolean> {
    const head = this.integrationHead
    if (!head) return false
    const diff = await this.backend.execute(`git -C ${this.repoDir} diff --quiet ${head} ${sha} --`)
    if (diff.exitCode === 0) return true
    if (diff.exitCode === 1) return false
    const said = (diff.stderr || diff.stdout).trim().slice(-500)
    throw new StageFailure(
      `could not tell whether ${sha.slice(0, 7)} changes anything against ${integrationBranch(this.c.repo)} at ${head.slice(0, 7)}: git exited ${diff.exitCode}: ${said}`,
    )
  }

  /**
   * The review approved work with nothing beyond the integration branch, so there is no pull request to open
   * (#1230): the agent's answer goes on the issue and the task is handed to a person with a cause of its own, which
   * the coordinator does not send back to build nothing again.
   */
  private async approvedNoChange(sha: string): Promise<RunResult> {
    const { deps, taskId, row, api, branch } = this.c
    const base = integrationBranch(this.c.repo)
    const reason = `the reviewer approved the agent's answer, and ${branch} holds no commit beyond ${base}, so there is no pull request to open: read the answer on the issue and close it, or send the task back with what to change`
    await api.commentOnIssue(
      row.repository,
      this.c.token,
      row.issueNumber,
      `The agent changed no code, and the reviewer approved its answer, so no pull request was opened:\n\n${this.summary.slice(0, 3_000)}`,
    )
    await enterRunStage(deps.db, taskId, 'handoff', {
      branch,
      sha,
      reason,
      cause: 'approved_no_change' satisfies HandoffCause,
      unchanged: true,
      agentSummary: this.summary.slice(0, 4_000),
      costUsd: this.cost,
    })
    return { status: 'handoff', branch, sha, pullRequestUrl: null, reason }
  }

  /**
   * The security review of approved work (#457), read-only, between the approval and `merge`. The deterministic floor
   * is read again on the commit, so no approval can skip it; the agent then reads the change at the highest effort its
   * engine offers. A finding of the floor, an unusable answer, a finding named before, or a second send-back too many
   * goes to a person; the first block goes back to the builder. Nothing when the review passes or the deployment has
   * no security step. An agent that cannot start is no approval: the work goes to a person.
   */
  private async secured(
    sha: string,
    attempt: number,
    here: StoredCheck[],
  ): Promise<RunResult | Reworked | undefined> {
    if (!this.securityRequired) return undefined
    const { deps, taskId, row, issue, state } = this.c
    const agent = this.security
    state.current = 'review'
    await enterRunStage(deps.db, taskId, 'review', {
      step: 'security',
      sha,
      attempt,
      ...(agent ? agentFacts(agent) : {}),
    })
    const base = await reviewBase(this.backend, this.repoDir, {
      ...this.integrationRemote,
      baseSha: this.baseSha,
    })
    const floor = await securityFloor(this.backend, this.repoDir, base)
    const stopped = (summary: string): ReviewVerdict => ({
      verdict: 'invalid',
      summary,
      findings: [],
    })
    let verdict: ReviewVerdict
    let skipped: string | undefined
    if (floor.some((f) => f.severity !== 'minor')) {
      verdict = { verdict: 'changes', summary: 'the deterministic floor blocks it', findings: [] }
    } else if (
      (skipped = skippedBecause(await securitySurfacesOf(this.backend, this.repoDir, base)))
    ) {
      verdict = { verdict: 'approve', summary: skipped, findings: [] }
    } else if (!agent) {
      verdict = stopped('no security agent could start: its highest effort is not known')
    } else {
      // Only the agent needs this context. A failed read supplies no evidence for a tracking issue.
      if (deps.listOpenIssues && this.securityIssues === undefined) {
        this.securityIssues = await deps
          .listOpenIssues(row.repository, this.c.token)
          .catch(() => null)
      }
      await this.roomFor('the security review', this.reviewMs)
      const diff = await securityDiff(this.backend, this.repoDir, base)
      const result = await this.settle(agent, 'security', attempt, (onEvent, _live, selection) =>
        agent.run(this.backend, {
          onEvent,
          ...selection,
          cwd: this.repoDir,
          timeoutMs: this.timeouts.reviewMs ?? DEFAULT_REVIEW_MS,
          prompt: withInstructions(
            this.instructions,
            'security',
            securityPrompt({
              repo: row.repository,
              issueNumber: row.issueNumber,
              title: issue.title,
              body: issue.body,
              baseSha: base,
              diff,
              knowledgeDir: this.feed?.dir,
              earlier: this.securityEarlier,
              plan: this.renderedPlan,
              clarifications: this.c.clarifications,
              openIssues: this.securityIssues,
              codeHistory: this.codeHistory.prompt(),
            }),
          ),
        }),
      )
      // The security agent reads and does not write. If it wrote anyway, none of it counts.
      await must(this.backend, `git -C ${this.repoDir} reset --hard ${sha}`)
      await must(this.backend, `git -C ${this.repoDir} clean -fdx -e node_modules`)
      verdict = result.ok
        ? parseSecurityVerdict(result.summary)
        : stopped(`the security review failed: ${result.summary}`)
    }
    const disagreement = this.codeHistory.disagreement(verdict)
    this.securityHistory.record(verdict)
    const decision = decideSecurity({
      disagreement,
      floor,
      verdict,
      seen: this.securitySeen,
      reworks: this.securityReworks,
      canRework: this.builder.resume !== undefined && !!this.sessionId,
    })
    const findings = [...floor, ...verdict.findings]
    await enterRunStage(deps.db, taskId, 'review', {
      step: 'security',
      sha,
      attempt,
      verdict: decision.kind === 'pass' ? 'approve' : verdict.verdict,
      outcome: decision.kind,
      summary: verdict.summary,
      findings,
      ...(skipped ? { agentSkipped: true, skippedBecause: skipped } : {}),
      ...(agent ? agentFacts(agent) : {}),
    })
    if (decision.kind === 'pass') return undefined
    for (const f of findings.filter((x) => x.severity !== 'minor'))
      this.securitySeen.add(findingKey(f))
    this.securityEarlier = findings
    if (decision.kind === 'rework') {
      this.securityReworks += 1
      const reworked = await this.rework(attempt + 1, decision.findings, [], sha)
      if (reworked) return { reworked }
    }
    const reason =
      decision.kind === 'handoff'
        ? decision.reason
        : 'the builder changed nothing in answer to the security review'
    return this.handOver(
      sha,
      attempt,
      here,
      { verdict: 'changes', summary: verdict.summary, findings },
      [],
      disagreement
        ? reviewDisagreement(disagreement)
        : { headline: 'The security review blocks this', reason, cause: 'security' },
    )
  }

  /**
   * The lenses over approved work (#548), read-only, after the security review and before `merge`. Each lens is the
   * lens agent (the reviewer's unless the owner chose another, #701) in a fresh session. In `auto` a blocking finding
   * sends the builder back once (`MAX_LENS_REWORKS`); what a lens still finds is kept for the pull request body. A lens never hands work over and never fails a task:
   * an answer or a read that fails is recorded and the work goes on.
   */
  private async lensed(sha: string, attempt: number): Promise<Reworked | undefined> {
    const mode = lensModeFromEnv(process.env)
    if (mode === 'off') return undefined
    const { deps, taskId, row, issue } = this.c
    const agent = this.lens ?? this.reviewer
    for (const lens of LENSES) {
      let documents: string[] = []
      let verdict: ReviewVerdict
      try {
        const base = await reviewBase(this.backend, this.repoDir, {
          ...this.integrationRemote,
          baseSha: this.baseSha,
        })
        documents = await documentPaths(this.backend, this.repoDir)
        if (documents.length === 0) continue
        this.c.state.current = 'review'
        await this.roomFor(`the ${lens.name} lens`, this.reviewMs)
        await enterRunStage(deps.db, taskId, 'review', {
          step: 'lens',
          lens: lens.name,
          sha,
          attempt,
          ...agentFacts(agent),
        })
        const diff = await securityDiff(this.backend, this.repoDir, base)
        const result = await this.settle(agent, 'lens', attempt, (onEvent, _live, selection) =>
          agent.run(this.backend, {
            onEvent,
            ...selection,
            cwd: this.repoDir,
            timeoutMs: this.timeouts.reviewMs ?? DEFAULT_REVIEW_MS,
            role: 'reviewer',
            prompt: withInstructions(
              this.instructions,
              'lens',
              lens.prompt({
                repo: row.repository,
                issueNumber: row.issueNumber,
                title: issue.title,
                body: issue.body,
                baseSha: base,
                diff,
                documents,
                knowledgeDir: this.feed?.dir,
                earlier: this.lensEarlier,
              }),
            ),
          }),
        )
        // The lens reads and does not write. If it wrote anyway, none of it counts.
        await must(this.backend, `git -C ${this.repoDir} reset --hard ${sha}`)
        await must(this.backend, `git -C ${this.repoDir} clean -fdx -e node_modules`)
        verdict = result.ok
          ? parseLensVerdict(result.summary)
          : {
              verdict: 'invalid',
              summary: `the ${lens.name} lens failed: ${result.summary}`,
              findings: [],
            }
      } catch (error) {
        // A stop, a quota or a cancelled task is the run's, not the lens's. A lens the sandbox has no time left
        // for is one that could not run: it is not started, and the next step asks the clock for itself.
        if (error instanceof QuotaStop || error instanceof TaskCancelled) throw error
        verdict = {
          verdict: 'invalid',
          summary: `the ${lens.name} lens could not run: ${error instanceof Error ? error.message : String(error)}`,
          findings: [],
        }
      }
      await deps.db.insert(reviewTable).values({
        taskId,
        round: attempt,
        sha,
        reviewer: lensReviewer(lens.name, agent.name),
        verdict: verdict.verdict,
        summary: verdict.summary,
        findings: verdict.findings,
      })
      const decision = decideLens({
        mode,
        verdict,
        reworks: this.lensReworks,
        canRework: this.builder.resume !== undefined && !!this.sessionId,
      })
      this.lensEarlier = verdict.findings
      if (decision.kind === 'pass') continue
      if (decision.kind === 'rework') {
        this.lensReworks += 1
        const reworked = await this.rework(attempt + 1, decision.findings, [], sha)
        if (reworked) return { reworked }
      }
      this.lensNotes = noteFindings([...this.lensNotes, ...decision.findings])
    }
    return undefined
  }

  /**
   * No approval and no attempts left (or no verdict to act on): a person takes it from here, with a
   * draft pull request, a comment on the issue and a pre-release of what the factory did get done.
   */
  /**
   * The last rework broke a check and no attempt is left, but an earlier commit of this run passed the checks and
   * was reviewed. Its tree comes back as a new commit (history is never rewritten), the checks run on it, and the
   * work goes to a person with that review, instead of failing with nothing to show. When the checks fail there
   * too, the run fails as it did before.
   */
  private async restoreReviewed(
    kept: Reviewed,
    reasons: string[],
    attempt: number,
  ): Promise<RunResult> {
    const short = kept.sha.slice(0, 7)
    const broke = `${NO_PULL_REQUEST}${reasons.join('; ')} (after ${attempt} attempts)`
    await must(
      this.backend,
      `git -C ${this.repoDir} restore --source=${kept.sha} --staged --worktree :/`,
    )
    if (await this.hasNothingToCommit()) throw new StageFailure(broke)
    const sha = await this.commitAndPush(
      `Restore ${short}, the last commit that passed the checks`,
      { attempt: attempt + 1, restoredFrom: kept.sha },
    )
    // The restored tree is the reviewed one, so it has the reviewed commit's level (#470).
    const reviewedRisk = this.risks.get(kept.sha)
    if (reviewedRisk) this.risk = { ...reviewedRisk, sha }
    const checked = await this.verify(sha, attempt + 1, { publish: true })
    if (!checked.verdict.open) {
      throw new StageFailure(
        `${NO_PULL_REQUEST}${checked.verdict.reasons.join('; ')} (after ${attempt + 1} attempts, the last on ${short} restored)`,
      )
    }
    return this.handOver(sha, kept.attempt, checked.here, kept.outcome, kept.counts, {
      headline: 'The last rework broke the checks',
      reason: `the last rework broke the checks (${reasons.join('; ')}), so the branch is back at ${short}, which passed them and was reviewed`,
      cause: 'checks_broke_after_review',
    })
  }

  /**
   * The builder changed nothing in answer to a review and said why. The reviewer reads those reasons on the same
   * commit, once: its earlier findings and the builder's answer are in its prompt, and it lowers a finding whose
   * reason holds. An approval goes on like any other; a review that still blocks goes to a person, with both sides.
   */
  private async arbitrate(
    sha: string,
    attempt: number,
    here: StoredCheck[],
    outcome: ReviewVerdict,
    counts: number[],
  ): Promise<RunResult | Reworked> {
    const judged = await this.review(sha, attempt + 1)
    if (judged.verdict === 'approve') return this.approved(sha, attempt + 1, here, judged)
    if (judged.verdict === 'invalid') return this.disputed(sha, attempt, here, outcome, counts)
    return this.disputed(sha, attempt + 1, here, judged, [
      ...counts,
      blockingCount(judged.findings),
    ])
  }

  /** The builder changed nothing in answer to a review, and the reviewer still blocks: a person reads both sides. */
  private disputed(
    sha: string,
    attempt: number,
    here: StoredCheck[],
    outcome: ReviewVerdict,
    counts: number[],
  ): Promise<RunResult> {
    const disagreement = this.securityHistory.disagreement(outcome)
    if (disagreement)
      return this.handOver(sha, attempt, here, outcome, counts, reviewDisagreement(disagreement))
    const said = oneLine(withoutLearned(this.summary)).slice(0, 700)
    return this.handOver(sha, attempt, here, outcome, counts, {
      headline: 'The builder and the reviewer disagree',
      reason: `the builder changed nothing in answer to the review, and said: ${said}`,
      cause: 'review_plateau',
    })
  }

  /** The files the checks wrote on this commit, linked to the panel when its address is configured. */
  private async artifactLinksAt(sha: string): Promise<string[]> {
    return artifactLinks(await artifactsAt(this.c.deps.db, this.c.taskId, sha), this.c.taskId)
  }

  private async handOver(
    sha: string,
    attempt: number,
    here: StoredCheck[],
    outcome: ReviewVerdict,
    counts: number[] = [],
    held?: Held,
  ): Promise<RunResult> {
    const { deps, taskId, row, api, branch, state } = this.c
    const reason =
      held?.reason ??
      (outcome.verdict === 'invalid'
        ? `the review gave no usable verdict: ${outcome.summary}`
        : `the reviewer still asked for changes after ${attempt} attempt${attempt === 1 ? '' : 's'}${roundsNote(counts.length, counts)}`)
    const empty = await this.reopenedOrEmpty(sha)
    if (empty) return empty
    state.current = 'pr'
    const pull = await api.openPullRequest(row.repository, this.c.token, {
      head: branch,
      base: integrationBranch(this.c.repo),
      title: `${NEEDS_A_PERSON}${this.title}`,
      draft: true,
      body: pullRequestBody({
        issueNumber: row.issueNumber,
        sha,
        rows: here,
        agentSummary: this.summary,
        review: { reviewer: this.reviewer.name, builder: this.builder.name, attempt, outcome },
        handoff: reason,
        plan: this.renderedPlan,
        repository: row.repository,
        artifacts: await this.artifactLinksAt(sha),
        taskId: this.c.taskId,
        ...(this.changeFacts ? { change: this.changeFacts } : {}),
        ...(this.risk ? { risk: this.risk } : {}),
      }),
    })
    // The review the person reads is on the pull request in GitHub too, not only in its description (#1180).
    await api
      .postPullRequestReview(row.repository, this.c.token, pull.number, {
        sha,
        body: reviewRecord({
          reviewer: this.reviewer.name,
          builder: this.builder.name,
          attempt,
          outcome,
        }),
      })
      .catch((error: unknown) => {
        console.log(
          JSON.stringify({
            event: 'review_not_recorded',
            taskId,
            number: pull.number,
            error: errorMessage(error),
          }),
        )
      })
    // The pull request opened earlier comes back as an earlier pass left it: ready, and with auto-merge on.
    await this.holdForPerson(pull.url)
    const comment = handoffComment({
      taskId,
      // The task as the `handoff` stage leaves it: its commit on a draft pull request.
      facts: {
        stage: 'handoff',
        headSha: sha,
        mergedSha: row.mergedSha,
        resolvedSha: row.resolvedSha,
        draft: true,
      },
      headline: held?.headline ?? 'The factory could not get this approved',
      reason,
      pullRequestUrl: pull.url,
      findings: outcome.findings,
      summary: outcome.summary,
      // `knowledge` is false only for a public issue by an untrusted author (`publicUntrusted`).
      untrusted: this.c.knowledge === false,
      // Reported only when the comment is posted: a trial posts none (#1960).
      report: held?.trial ? undefined : { key: `handoff/${taskId}/${sha}`, to: reportEnforcement },
    })
    if (!held?.trial)
      await api.commentOnIssue(row.repository, this.c.token, row.issueNumber, comment)
    // A repository that keeps the merge gets no pre-release tag from the factory (#1550).
    const handed =
      this.c.repo.delivery === 'pull_request'
        ? undefined
        : await this.deliver(sha, pull.url, attempt)
    const detail = {
      branch,
      sha,
      reason,
      cause:
        held?.cause ??
        ((outcome.verdict === 'invalid'
          ? 'review_unusable'
          : 'review_plateau') satisfies HandoffCause),
      pullRequestUrl: pull.url,
      findings: outcome.findings,
      costUsd: this.cost,
      ...(this.changeFacts ? { change: this.changeFacts } : {}),
      ...(this.risk ? { risk: this.risk } : {}),
      attempts: attempt,
      ...(handed ? describeDelivery(handed) : {}),
    }
    if (held?.trial) {
      // In `auto` the evaluation integrates work that passes, as an approval would (#1482).
      const merge =
        deps.evaluationMode === 'auto' && !(await this.needsApproval())
          ? await this.mergeDetail(sha, attempt, here, outcome)
          : undefined
      await queueEvaluation(
        taskId,
        {
          ...detail,
          cause: 'agent_configuration',
          integration: integrationBranch(this.c.repo),
          ...(held.configuration ? { configuration: held.configuration } : {}),
          ...(merge ? { merge } : {}),
        },
        comment,
      )
      return { status: 'evaluating', branch, sha, pullRequestUrl: pull.url }
    }
    await enterRunStage(deps.db, taskId, 'handoff', detail, { pullRequestUrl: pull.url })
    return {
      status: 'handoff',
      branch,
      sha,
      pullRequestUrl: pull.url,
      reason,
      preRelease: handed && 'tag' in handed ? handed.tag : undefined,
    }
  }

  /**
   * The blocking findings of the review rounds before the one a resumed run starts at, read from what
   * the earlier part of the run stored. The review of the claim that the issue is resolved is not one.
   */
  private async priorCounts(): Promise<number[]> {
    const { deps, taskId, resuming } = this.c
    if (!resuming) return []
    // A run that ended (delivered, handed off, failed, cancelled) is not this one: only what came after
    // the last such stage belongs to the run that parked, whose rounds a continuation numbers again.
    const [ended] = await deps.db
      .select()
      .from(stageEvent)
      .where(and(eq(stageEvent.taskId, taskId), inArray(stageEvent.stage, ENDING_STAGES)))
      .orderBy(desc(stageEvent.id))
      .limit(1)
    const rows = await deps.db
      .select()
      .from(reviewTable)
      .where(and(eq(reviewTable.taskId, taskId), notLike(reviewTable.reviewer, `${LENS_PREFIX}%`)))
      .orderBy(asc(reviewTable.id))
    const byRound = new Map<number, number>()
    for (const r of rows) {
      if (ended && r.at <= ended.at) continue
      if (r.sha === this.baseSha) continue
      this.codeHistory.record({ ...r, findings: r.findings as Finding[] })
      byRound.set(r.round, blockingCount(r.findings as Finding[]))
      // The run that parked asked for changes last: its continuation reviews against those findings.
      this.earlier =
        r.verdict === 'changes' ? { sha: r.sha, findings: r.findings as Finding[] } : undefined
    }
    const events = await deps.db
      .select({ detail: stageEvent.detail })
      .from(stageEvent)
      .where(
        and(
          eq(stageEvent.taskId, taskId),
          eq(stageEvent.stage, 'review'),
          ended ? gt(stageEvent.id, ended.id) : undefined,
        ),
      )
      .orderBy(asc(stageEvent.id))
    for (const { detail } of events) {
      const event = detail as (ReviewVerdict & { step?: string }) | null
      if (
        event?.step !== 'security' ||
        !event.verdict ||
        typeof event.summary !== 'string' ||
        !Array.isArray(event.findings)
      )
        continue
      this.securityHistory.record(event)
      this.securityEarlier = event.findings
    }
    const counts: number[] = []
    for (let round = 1; round < resuming.attempt; round++) {
      const count = byRound.get(round)
      if (count !== undefined) counts.push(count)
    }
    return counts
  }

  /**
   * Checks the commit and has it reviewed, up to three attempts, or six while the blocking findings fall. Failing checks and a review that
   * asks for changes send the work back to the same agent session; an approval moves the task to `merge`,
   * and running out of attempts after green checks hands the work to a person.
   */
  async loop(pushed: string): Promise<RunResult> {
    let sha = pushed
    const counts = await this.priorCounts()
    // The last commit of this run that passed the checks and was reviewed: a later rework may break it (#216).
    let reviewed: Reviewed | undefined
    // The checks that failed on the commit before, while they keep failing.
    let failedBefore: CheckResult[] | undefined
    for (let attempt = this.c.resuming?.attempt ?? 1; ; attempt++) {
      const canRework =
        this.checkReworks < MAX_CHECK_REWORKS &&
        this.builder.resume !== undefined &&
        !!this.sessionId
      const fixed = await this.applyFixes(sha, { attempt })
      sha = fixed.sha
      const checked = await this.verify(sha, attempt, { publish: true, fixed })

      if (!checked.verdict.open) {
        const failed = failingChecks(checked.results)
        // The same checks failed on the commit before, so the rework did not fix them: they may be the base's (#219).
        if (sameChecks(failedBefore, failed)) await this.refuseRedBase(failed)
        failedBefore = failed
        if (!canRework) {
          if (reviewed) return this.restoreReviewed(reviewed, checked.verdict.reasons, attempt)
          const after = attempt > 1 ? ` (after ${attempt} attempts)` : ''
          throw new StageFailure(`${NO_PULL_REQUEST}${checked.verdict.reasons.join('; ')}${after}`)
        }
        // A builder that changed nothing said the failure is not its change's: a timeout, often, and then the
        // checks run again on the same commit, within the same attempts. When the failing checks fail on the
        // integration branch too, the failure is the base's, and no rework fixes it (#219).
        this.checkReworks += 1
        const reworked = await this.rework(attempt + 1, [], failed)
        if (reworked === undefined) await this.refuseRedBase(failed)
        sha = reworked ?? sha
        continue
      }

      failedBefore = undefined
      const kept = counts.length === 0 ? await this.approvalKept(sha, attempt) : undefined
      if (kept) {
        const done = await this.approved(sha, attempt, checked.here, kept)
        if (!('reworked' in done)) return done
        sha = done.reworked
        continue
      }
      const outcome = await this.review(sha, attempt)
      if (outcome.verdict === 'approve') {
        const done = await this.approved(sha, attempt, checked.here, outcome)
        if (!('reworked' in done)) return done
        sha = done.reworked
        continue
      }
      const disagreement = this.securityHistory.disagreement(outcome)
      if (disagreement)
        return this.handOver(
          sha,
          attempt,
          checked.here,
          outcome,
          counts,
          reviewDisagreement(disagreement),
        )
      counts.push(blockingCount(outcome.findings))
      reviewed = { sha, attempt, here: checked.here, outcome, counts: [...counts] }
      const mayRework =
        this.builder.resume !== undefined &&
        !!this.sessionId &&
        reviewAllowsRework(counts.length, counts)
      if (outcome.verdict === 'changes' && mayRework) {
        const reworked = await this.rework(attempt + 1, outcome.findings, [], sha)
        if (reworked === undefined) {
          const done = await this.arbitrate(sha, attempt, checked.here, outcome, counts)
          if (!('reworked' in done)) return done
          sha = done.reworked
          continue
        }
        sha = reworked
        continue
      }
      return this.handOver(sha, attempt, checked.here, outcome, counts)
    }
  }
}

/** The rework budgets a run has spent, as a `waiting` event keeps them. */
export interface ReworkBudgets {
  checkReworks: number
  securityReworks: number
  securitySeen: string[]
  lensReworks: number
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0

/** The budgets a `waiting` event kept, or none spent when it kept none (a question asked before #874). */
export function budgetsOf(detail: unknown): ReworkBudgets {
  const kept = (detail as { budgets?: Record<string, unknown> } | null | undefined)?.budgets ?? {}
  const seen = Array.isArray(kept.securitySeen) ? kept.securitySeen : []
  return {
    checkReworks: count(kept.checkReworks),
    securityReworks: count(kept.securityReworks),
    securitySeen: seen.filter((key): key is string => typeof key === 'string'),
    lensReworks: count(kept.lensReworks),
  }
}

/** The transcript keeps three roles: the planner is read as the builder, the security reviewer as the reviewer. */
function transcriptRole(
  role: 'builder' | 'planner' | 'reviewer' | 'merger' | 'security' | 'lens',
): 'builder' | 'reviewer' | 'merger' {
  return role === 'planner' ? 'builder' : role === 'security' || role === 'lens' ? 'reviewer' : role
}

/** What a stage records about the agent working in it, so the panel can say who it is and on which model. */
function agentFacts(agent: CodingHarness): { harness: string; model?: string; effort?: string } {
  return {
    harness: agent.name,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
  }
}

/** The reviewer as a review stage records it: the name under `reviewer`, as it always was, with model and effort. */
function reviewerFacts(agent: CodingHarness): {
  reviewer: string
  model?: string
  effort?: string
} {
  const { harness, ...rest } = agentFacts(agent)
  return { reviewer: harness, ...rest }
}
