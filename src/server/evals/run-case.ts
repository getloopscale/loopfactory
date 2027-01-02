import { selectSkills } from '../factory/skill-catalog'
import { checkoutSkills } from '../factory/skill-source'
import type { SkillConfig, SkillRole, SkillBundle } from '../../shared/skills'
import { CODEX_PRICING } from '../factory/codex-cost'
import type { Instructions } from '../../shared/repository-configuration'
import { withInstructions } from '../factory/role-instructions'
import { overlaidInstructions, overlaidSkills } from '../factory/overlay'
import type { Overlay } from '../../shared/overlay'
import { randomUUID } from 'node:crypto'
import { guardOutage, type ToolGuardBlock } from '../agents/hooks/tool-guard'

import type { SandboxBackend } from 'loopzero-agents/sandbox'

import {
  DEFAULT_CHECK_MS,
  DEFAULT_REVIEW_MS,
  NoTimeForAgent,
  NoTimeForStep,
  agentTimeLeft,
  fitToSession,
  planStep,
} from '../factory/agent-time'
import {
  changePlanPrompt,
  givenPlanPrompt,
  implementPlanPrompt,
  parseNewChangePlan,
  planAgainPrompt,
  renderChangePlan,
  type ChangePlan,
} from '../factory/change-plan'
import type { CodingRole } from '../factory/agent-plugin'
import { BaseProbe, sameChecks } from '../factory/base-checks'
import { cloneRepository } from '../factory/clone'
import { prepareDeclaredPackageManager } from '../factory/package-manager'
import { uploadChangesetCheck } from '../factory/changeset-check'
import {
  failedInstall,
  failingChecks,
  prepareInstall,
  runChecks,
  type CheckResult,
  type CheckSpec,
  type PreparedInstall,
} from '../factory/evidence'
import { FIX_COMMIT_MESSAGE, runFixes } from '../factory/fixes'
import type { RiskAssessment } from '../../shared/panel'
import { assessmentFor, assessRisk } from '../factory/risk'
import { ReviewHistory } from '../factory/review-disagreement'
import { diffFacts, securityDiff, securityFloor, securitySurfacesOf } from '../factory/diff-facts'
import {
  decideSecurity,
  skippedBecause,
  findingKey,
  parseSecurityVerdict,
  securityPrompt,
} from '../factory/security-review'
import {
  LENSES,
  decideLens,
  documentPaths,
  lensModeFromEnv,
  parseLensVerdict,
} from '../factory/lens-review'
import type { CheckRun, RequiredByCheck } from '../factory/required-files'
import {
  answerOf,
  buildPrompt,
  type CodingHarness,
  type HarnessInput,
  type HarnessResult,
  providerRefusal,
} from '../factory/harness'
import {
  blockingCount,
  OUTSIDE_THE_PLAN,
  parseVerdict,
  withAcceptance,
  reviewAllowsRework,
  reviewPrompt,
  reworkPrompt,
  type EarlierReview,
  type Finding,
  type ReviewVerdict,
} from '../factory/review'
import { DEFAULT_TIMEOUTS, PLAN_MS } from '../factory/run'
import {
  addsProofFinding,
  checksForHead,
  alongside,
  blockedByProof,
  proveTests,
  provedOnce,
  testProofModeFromEnv,
  type TestProof,
} from '../factory/test-proof'
import {
  COMMIT_MESSAGE,
  GITCONFIG,
  INSTANCE,
  MAX_CHECK_REWORKS,
  gitConfig,
  must,
  oneLine,
} from '../factory/run-support'
import {
  createIsolatedSandbox,
  type IsolatedSandbox,
  type IsolatedSandboxProvider,
  type SandboxSpec,
} from '../factory/sandbox'
import { ownPassCost, reportsSessionTotal } from '../factory/session-cost'
import { cutToBytes, redactSecrets } from '../factory/transcript'
import { KnowledgeFeed } from '../knowledge/feed'
import type { KnowledgeSource } from '../knowledge/source'

import type { EvalCase } from './cases'
import {
  caseOutcome,
  errorCause,
  type FailureCause,
  MEASURED_ITS_BASE,
  type CaseEnd,
  type CaseResult,
  type MeasuredCase,
  type CaseStep,
  type CaseStepName,
  type CaseTiming,
  type FailedCheckOutput,
} from './compare'
import { readBounded, TransferTooLarge, type judgeCase, type Delivery } from './judge-case'
import { keepOnlyBaseHistory } from './base-history'
import { whenSlotFree } from './sandbox-slot'

export type EvalDeps = {
  /** The outer evaluation sandbox has already cloned this case and removed GitHub access. */
  trial?: { repoDir: '/tmp/case'; transcript: (role: string, summary: string) => void }
  judgeCase?: typeof judgeCase
  skillConfig?: SkillConfig
  skillRepository?: string
  checkout?: SkillBundle[]
  instructions?: Instructions
  /** The overlay of the case's repository (`RepoConfig.overlay`), applied as a task's run applies it (#1728). */
  overlay?: Overlay
  sandbox: IsolatedSandboxProvider
  builder: CodingHarness
  reviewer: CodingHarness
  /** The agent that writes the plan when it is not the builder, as `Run.planChange` uses it. */
  planner?: CodingHarness
  /**
   * The security reviewer of approved work, as `Run.secured` uses it. `null` is an agent that could not start,
   * which blocks every approval; left out, the case has no security step.
   */
  security?: CodingHarness | null
  /** The agent that runs the lenses when it is not the reviewer, as `Run.lensed` uses it (#701). */
  lens?: CodingHarness
  author: { name: string; email: string }
  /** The knowledge base every agent reads; left out, the agents work without one. */
  knowledge?: KnowledgeSource
  /** The limits a run of the case's repository has (`resolveTimeouts`); left out, the factory's default. */
  timeouts?: typeof DEFAULT_TIMEOUTS
}

/** A case that ended before a verdict: the agent stopped, asked something, or changed nothing. */
class Stopped extends Error {
  constructor(
    message: string,
    readonly failureCause?: FailureCause,
    /** What the builder said last, kept only where nothing else tells why the case stopped. */
    readonly agentSummary?: string,
  ) {
    super(message)
  }
}

/** The most of the builder's last words a result keeps, in bytes of UTF-8. */
export const AGENT_SUMMARY_MAX_BYTES = 4000

const COMMIT = /^[0-9a-f]{40}$/

const ABANDONED = 'abandoned: the suite ran out of time'

/** Ends an abandoned case where it stands, so it starts nothing more. */
function ensureLive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Stopped(ABANDONED)
}

/**
 * Whether the harness reported, from its own error status, that the provider refused or failed the pass (its quota,
 * the login, an error of its own), the same field `Run` reads. A cut at the time limit is not, whatever the provider
 * also said: an agent that runs out of time is a failure of the case (#954, #1045).
 */
const refusedByProvider = (result: HarnessResult): boolean =>
  result.timedOut !== true && providerRefusal(result) !== undefined

/**
 * The steps a case finished, timed one after another from the case's start (#711). A step that throws still took its
 * time and is kept, but an agent pass refused for want of time never started; one still running when the result is
 * read is not kept. The proof of the tests runs alongside the review (#716), so those two steps overlap and
 * `unaccountedMs` can be below zero by the overlap.
 */
export class CaseClock {
  private readonly steps: CaseStep[] = []

  constructor(private readonly started = Date.now()) {}

  async time<T>(step: CaseStepName, work: () => Promise<T>, role?: string): Promise<T> {
    const from = Date.now()
    const done = () => this.steps.push({ step, ...(role ? { role } : {}), ms: Date.now() - from })
    try {
      const result = await work()
      done()
      return result
    } catch (error) {
      if (!(error instanceof NoTimeForAgent)) done()
      throw error
    }
  }

  /** How long the case took and where that time went, read at the same instant so they add up. */
  read(): { durationMs: number; timing: CaseTiming } {
    const durationMs = Date.now() - this.started
    const steps = this.steps.map((s) => ({ ...s }))
    const counted = steps.reduce((sum, s) => sum + s.ms, 0)
    return { durationMs, timing: { steps, unaccountedMs: durationMs - counted } }
  }
}

/**
 * One case run the way the factory runs a task (`factory/run.ts`): the same prompts, agents, plan, checks,
 * facts about the diff and review, and the same budgets: `MAX_CHECK_REWORKS` for failing checks and the review's own rounds. A step added to `Run` is added here too,
 * or the suite measures a factory that no longer exists. It writes nowhere but the sandbox: GitHub is
 * reachable without a credential, so the clone works and a push cannot.
 *
 * The steps of `Run` it does not take, each declared here (#876):
 * - Nothing is pushed, delivered or recorded: no stage, no stored review, check or plan, no pull request, no handoff
 *   or merge.
 * - The base never moves: no merge of the integration branch (`mergedBeforeIntegration`, `mergeWithoutAgent`, the
 *   merge agent, `mergeBase`), no `reviewBase` (the change is measured from the case's base), no `approvalKept`.
 * - The plan: a case has no `planFirst` and always plans when a planner apart from the builder is given, even for a
 *   builder that cannot resume, where `Run.planChange` plans nothing (and refuses a planner apart that cannot resume).
 * - No question is asked: its prompt says nobody answers (`askQuestions: false`), so, like a `Run` in a repository
 *   with questions off, a summary that ends with a question is only a summary and the case goes on (#871).
 * - No change: `Run.resolvedAlready` (the claim that the issue is already resolved, its review, and the build after
 *   a refuted claim) and `refuseWhenBlocked` are not mirrored; a case that changes nothing ends as stopped, after
 *   the fixes on the first pass.
 * - `heldFor`: approved work the factory hands over instead of integrating ends here as approved.
 * - `Run.verify` refuses a checkout that is not the pushed commit or is dirty, and decides by `gate` over the stored
 *   checks; a case commits what is left and decides by `failingChecks` on this round alone.
 * - The clone holds only the history of the case's base (`keepOnlyBaseHistory`): a `Run` clones the repository as
 *   it was when the task ran, and a case cloning it today would find the work merged since, its own answer among
 *   it, on `origin/main` and in the tags (#1576).
 * - The knowledge feed is always opened: a case has no issue author or repository visibility, so it never asks
 *   `knowledgeAllowed`, and a case from a stranger's issue of a public repository reads the base a `Run` on it
 *   would not (#843, #933).
 */
class CaseRun {
  /** The last review that asked for changes: the next round starts from its findings. */
  private earlier: EarlierReview | undefined
  /** What the builder said to the last review's findings, kept across a check rework. */
  private reviewAnswer: string | undefined
  cost = 0
  private costComplete = true
  private estimated = false
  private reviewerCost = 0
  private securityCost = 0
  private lensCost = 0
  private lensReworks = 0
  private lensEarlier: Finding[] = []
  /** A review gave a valid verdict at some point of the case. */
  private verdictSeen = false
  attempts = 1
  reviewRounds = 0
  /** The verdict of each review round that completed, as it came back. */
  readonly reviews: ReviewVerdict[] = []
  /** The findings that block, in each review round so far. */
  private readonly blockingCounts: number[] = []
  /** The reworks failing checks asked for, apart from the review's rounds, as `Run.loop` counts them. */
  private checkReworks = 0
  /** The last commit this case made or found, from which the next round counts what the builder committed. */
  private committed: string | undefined
  /** The last commit the fixes ran on or made, so they never run twice on the same commit, as in `Run`. */
  private fixedHead: string | undefined
  private sessionId: string | undefined
  /** The running total each agent session last reported, for a harness that reports one (#1783). */
  private readonly sessionTotals = new Map<string, number>()
  /** What the builder meant to change, written before it changed anything. */
  private plan: ChangePlan | undefined
  /** What the builder said when it last finished, where it gives its reasons. */
  private summary = ''
  /** Every result of the checks in this case, with the commit it ran on. */
  private readonly checkRuns: CheckRun[] = []
  /** Whether the checks the case failed fail on its base too, as `Run` asks it. */
  private readonly baseProbe = new BaseProbe()
  /** What the tests of each head proved, once per head, as `Run.provesTests` keeps it (#550). */
  private readonly proofs = new Map<string, TestProof>()
  private readonly started = Date.now()
  private readonly securitySeen = new Set<string>()
  private securityReworks = 0
  private securityEarlier: Finding[] = []
  private readonly codeHistory = new ReviewHistory('code')
  private readonly securityHistory = new ReviewHistory('security')
  /** Report the disagreement only after scoring, since it quotes another reviewer's findings. */
  private disagreement?: string
  /** How many tool calls the trust layer's guard blocked and modified across the case's passes (#1957). */
  private guardBlocked = 0
  private guardModified = 0
  /** Each call the guard refused under a policy, by tool and policy, as the run records its enforcement events. */
  private readonly guardRefusals: { tool: string; policy: string }[] = []
  /** The refused writes that held the planted weakness of a case written to be blocked (`guardStopped`). */
  private readonly guardStopped: string[] = []
  /** What the deterministic floor blocked in any round: a case written to be blocked passes on it. */
  private readonly floorFound: string[] = []

  constructor(
    private readonly deps: EvalDeps,
    private readonly c: EvalCase,
    private readonly sandbox: IsolatedSandbox,
    private readonly repoDir: string,
    private readonly knowledgeDir: string | undefined,
    private readonly signal?: AbortSignal,
    private readonly clock = new CaseClock(),
  ) {}

  /**
   * Every agent call goes through here. An abandoned case starts none, and a call that answers after the case
   * was abandoned ends it, so nothing after it runs against the stopped sandbox.
   */
  private async agentCall(
    step: CaseStepName,
    role: string,
    start: () => Promise<HarnessResult>,
    harness?: CodingHarness,
  ): Promise<HarnessResult> {
    ensureLive(this.signal)
    let result: HarnessResult
    try {
      result = await this.clock.time(step, start, role)
    } catch (error) {
      // A lens may let the case continue after a failed call, but its cost is still unknown.
      this.costComplete = false
      throw error
    }
    this.deps.trial?.transcript(role, redactSecrets(result.summary))
    // The same step as a task's run (#1957): each refusal of the trust layer is recorded, and an outage of its
    // guard fails the case, so an evaluation measures the guarded factory.
    for (const block of result.toolGuard?.blocks ?? []) {
      this.deps.trial?.transcript(role, `enforcement: ${block.tool}: ${redactSecrets(block.reason)}`)
      if (block.policy) this.guardRefusals.push({ tool: block.tool, policy: block.policy })
      const stopped = guardStopped(block, this.c, this.repoDir)
      if (stopped) this.guardStopped.push(stopped)
    }
    this.guardBlocked += result.toolGuard?.blocked ?? 0
    this.guardModified += result.toolGuard?.modified ?? 0
    const outage = guardOutage(role, result.toolGuard)
    if (outage) throw outage
    result = this.ownCost(harness, result)
    const cost = result.costUsd
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
      this.cost += cost
      if (result.costEstimated) this.estimated = true
    } else {
      this.costComplete = false
      // Per-role totals also consume this result. Keep an invalid provider value out of both.
      result = { ...result, costUsd: undefined }
    }
    ensureLive(this.signal)
    return result
  }

  /**
   * A harness that resumes its agent session may report the session's running total (Claude Code): the case counts
   * what this pass added to it, as the factory books it (`passCostOf`).
   */
  private ownCost(harness: CodingHarness | undefined, result: HarnessResult): HarnessResult {
    const reported = result.costUsd
    if (!harness || !result.sessionId || typeof reported !== 'number') return result
    if (!reportsSessionTotal(harness.name) || !Number.isFinite(reported)) return result
    const before = this.sessionTotals.get(result.sessionId) ?? 0
    this.sessionTotals.set(result.sessionId, Math.max(before, reported))
    return { ...result, costUsd: ownPassCost(harness.name, reported, before) }
  }

  private get backend(): SandboxBackend {
    return this.sandbox.backend
  }
  private get git() {
    return `GIT_CONFIG_GLOBAL=${GITCONFIG} git -c core.hooksPath=/dev/null -C ${this.repoDir}`
  }
  private get limits() {
    return fitToSession(this.deps.timeouts ?? DEFAULT_TIMEOUTS, this.deps.sandbox.maxSessionMs)
  }

  /** Keep the session and stop the case if the pass did not finish. */
  private settle(result: HarnessResult, what: string): HarnessResult {
    this.sessionId = result.sessionId ?? this.sessionId
    if (!result.ok) {
      // The summary can hold the agent's own last words, so it is the reason only, never the cause (#954).
      const said = `${what}: ${oneLine(result.summary).slice(0, 300)}`
      throw new Stopped(said, refusedByProvider(result) ? 'environment' : undefined)
    }
    return result
  }

  /**
   * As `Run.roomFor`: a step that may take `neededMs` is not started when the sandbox has less left. A case has
   * one sandbox session, so there is no new one to move to, and the case ends unmeasured like a pass with no time.
   * A lens catches it and the case goes on without that lens, as in `Run.lensed`.
   */
  private roomFor(step: string, neededMs: number): void {
    const elapsed = Date.now() - this.started
    planStep(step, neededMs, this.limits, { runElapsedMs: elapsed, sessionElapsedMs: elapsed })
  }
  private get checkMs(): number {
    return this.limits.checkMs ?? DEFAULT_CHECK_MS
  }
  private get reviewMs(): number {
    return this.limits.reviewMs ?? DEFAULT_REVIEW_MS
  }

  /** The repository's instructions with its overlay's after them, as `Run` gives them. */
  private get instructions() {
    return overlaidInstructions(this.deps.instructions, this.deps.overlay)
  }

  private skills(role: SkillRole) {
    const { skillConfig, skillRepository, checkout } = this.deps
    const repository = skillRepository ?? this.c.repository
    return skillConfig
      ? selectSkills(overlaidSkills(skillConfig, repository, this.deps.overlay), repository, role, checkout)
      : undefined
  }
  private agentInput(prompt: string, longest = Infinity, role?: CodingRole): HarnessInput {
    return {
      ...(role ? { role } : {}),
      skills: this.skills(role ?? 'builder'),
      cwd: this.repoDir,
      prompt: withInstructions(this.instructions, role ?? 'builder', prompt),
      timeoutMs: Math.min(agentTimeLeft(this.limits, Date.now() - this.started), longest),
    }
  }

  private buildInput(): Parameters<typeof buildPrompt>[0] {
    const { c } = this
    return {
      repo: c.repository,
      issueNumber: c.issueNumber,
      title: c.title,
      body: c.body,
      branch: `factory/${c.issueNumber}`,
      askQuestions: false,
      knowledgeDir: this.knowledgeDir,
      checks: c.checks,
      installFailed: failedInstall(this.installed),
    }
  }

  /** The install before the builder's first pass, as `Run.installProject` keeps it. */
  private installed: PreparedInstall | undefined

  /**
   * The builder's work, as `Run.build` does it: a builder that can continue a session first writes a plan
   * (`Run.planChange`), what the planning turn changed is thrown away, and the work continues that session.
   */
  async build(): Promise<void> {
    const { builder, planner } = this.deps
    this.installed = await this.clock.time('install', () =>
      prepareInstall(this.backend, this.repoDir, this.checks, this.limits.checkMs ?? DEFAULT_CHECK_MS),
    )
    const apart = planner !== undefined && planner.name !== builder.name
    const discarded =
      apart || builder.resume ? await this.planChange(apart ? planner : builder) : undefined
    const result = await this.agentCall('build', 'builder', () => {
      if (apart && this.plan) {
        const prompt = givenPlanPrompt(this.buildInput(), this.plan, planner.name)
        return builder.run(this.backend, this.agentInput(prompt, Infinity, 'builder'))
      }
      return discarded === undefined
        ? builder.run(this.backend, this.agentInput(buildPrompt(this.buildInput()), Infinity, 'builder'))
        : builder.resume!(
            this.backend,
            this.sessionId!,
            this.agentInput(implementPlanPrompt({ discarded, askQuestions: false }), Infinity, 'builder'),
          )
    }, builder)
    this.settle(result, 'the agent did not finish')
    this.summary = result.summary
  }

  /** Writes the plan and answers whether the planning turn left edits, which are thrown away. */
  private async planChange(planner: CodingHarness): Promise<boolean> {
    const input = this.agentInput(changePlanPrompt(this.buildInput()), PLAN_MS, 'planner')
    const first = this.settle(
      await this.agentCall('plan', 'planner', () => planner.run(this.backend, input), planner),
      'the agent did not finish the plan',
    )
    this.plan = parseNewChangePlan(answerOf(first)) ?? (await this.planAgain(planner, input.timeoutMs))
    const pending = await must(this.backend, `git -C ${this.repoDir} status --porcelain`)
    if (pending.stdout.trim() === '') return false
    await must(this.backend, `git -C ${this.repoDir} reset --hard ${this.c.baseSha}`)
    await must(this.backend, `git -C ${this.repoDir} clean -fd`)
    return true
  }

  /** The planning turn ended with no plan that could be read: one more turn, asking for the plan alone. */
  private async planAgain(planner: CodingHarness, timeoutMs: number): Promise<ChangePlan> {
    if (!planner.resume || !this.sessionId) throw new Stopped('the agent wrote no plan')
    const again = await this.agentCall('plan', 'planner', () =>
      planner.resume!(this.backend, this.sessionId!, {
        cwd: this.repoDir,
        timeoutMs,
        prompt: withInstructions(this.instructions, 'planner', planAgainPrompt()),
        role: 'planner',
        skills: this.skills('planner'),
      }),
      planner,
    )
    this.sessionId = again.sessionId ?? this.sessionId
    const plan = again.ok ? parseNewChangePlan(answerOf(again)) : undefined
    if (!plan) throw new Stopped(`the agent wrote no plan: ${oneLine(again.summary).slice(0, 300)}`)
    return plan
  }

  /**
   * The last rework broke the checks and no attempt is left: the reviewed commit's tree comes back as a new
   * commit and the checks run on it, as `Run.restoreReviewed` does (#216). The case ends as it would have there,
   * or on the checks when they fail on it too.
   */
  private async restoreReviewed(
    kept: { sha: string; end: CaseEnd },
    failed: CheckResult[],
  ): Promise<CaseEnd> {
    await must(
      this.backend,
      `git -C ${this.repoDir} restore --source=${kept.sha} --staged --worktree :/`,
    )
    if (!(await this.hasChange())) return checksFailed(failed)
    await this.commitAll(`evaluation of ${this.c.id}, ${kept.sha.slice(0, 7)} restored`)
    this.committed = (await must(this.backend, `${this.git} rev-parse HEAD`)).stdout.trim()
    const again = await this.check(this.committed)
    return again.length > 0 ? checksFailed(again) : kept.end
  }

  /** Sends the work back to the builder, as `Run.rework`. Answers whether the builder changed anything. */
  private async rework(
    findings: Finding[],
    failed: CheckResult[],
    reviewedSha?: string,
  ): Promise<boolean> {
    this.attempts++
    const prompt = reworkPrompt({
      findings,
      failedChecks: failed,
      checks: this.checks,
      ...(reviewedSha ? { reviewedSha, changeBase: this.c.baseSha } : {}),
    })
    const result = await this.agentCall('rework', 'builder', () =>
      this.deps.builder.resume!(this.backend, this.sessionId!, this.agentInput(prompt, Infinity, 'builder')),
      this.deps.builder,
    )
    this.settle(result, 'the agent did not finish the rework')
    this.summary = result.summary
    if (findings.length > 0) this.reviewAnswer = result.summary
    return this.hasChange()
  }

  /** Whether the checkout holds something past the last commit of the case: a file left or a commit made. */
  private async hasChange(): Promise<boolean> {
    const changes = await must(this.backend, `git -C ${this.repoDir} status --porcelain`)
    if (changes.stdout.trim() !== '') return true
    const since = this.committed ?? this.c.baseSha
    const ahead = await must(this.backend, `git -C ${this.repoDir} rev-list --count ${since}..HEAD`)
    return Number(ahead.stdout.trim()) > 0
  }

  /**
   * Commits what the builder left, in the sandbox only, and answers the commit. A commit the builder made by
   * itself (a merge does) counts as its change and goes as it is, the same as `Run.commitAndPush`.
   */
  private async commit(): Promise<string> {
    if (!(await this.hasChange())) {
      // Only the first step of `Run.resolvedAlready`: on the first pass, fixes that change the starting commit make
      // the change. The claim that the issue is resolved, and its review, are not mirrored (see the class header).
      const fixed = this.committed === undefined ? await this.applyFixes(this.c.baseSha) : undefined
      if (fixed && fixed !== this.c.baseSha) return fixed
      throw new Stopped(
        'the agent made no change',
        undefined,
        cutToBytes(redactSecrets(this.summary), AGENT_SUMMARY_MAX_BYTES),
      )
    }
    const changes = await must(this.backend, `git -C ${this.repoDir} status --porcelain`)
    if (changes.stdout.trim() !== '')
      await this.commitAll(`evaluation of ${this.c.id}, attempt ${this.attempts}`)
    this.committed = (await must(this.backend, `${this.git} rev-parse HEAD`)).stdout.trim()
    return this.committed
  }

  /** Commits everything in the checkout, in the sandbox only. The message goes in by file. */
  private async commitAll(message: string): Promise<void> {
    await this.backend.uploadFile(GITCONFIG, gitConfig(this.deps.author))
    await this.backend.uploadFile(COMMIT_MESSAGE, `${message}\n`)
    await must(this.backend, `${this.git} add -A`)
    await must(this.backend, `${this.git} commit -F ${COMMIT_MESSAGE}`)
  }

  /** The repository's fix commands, then their change as its own commit in the sandbox, as `Run.applyFixes`. */
  private async applyFixes(sha: string): Promise<string> {
    const fixes = this.c.fixes ?? []
    if (fixes.length === 0 || sha === this.fixedHead) return sha
    const { changed } = await this.clock.time('fixes', () =>
      runFixes(this.backend, this.repoDir, fixes, this.limits.checkMs ?? DEFAULT_CHECK_MS),
    )
    this.fixedHead = sha
    if (!changed) return sha
    await this.commitAll(FIX_COMMIT_MESSAGE)
    this.committed = (await must(this.backend, `${this.git} rev-parse HEAD`)).stdout.trim()
    this.fixedHead = this.committed
    return this.committed
  }

  /** The end of a case whose failing checks fail on its base too, or nothing when any passes there. */
  private async failingOnBase(failed: CheckResult[]): Promise<CaseEnd | undefined> {
    const red = await this.clock.time('base_checks', () =>
      this.baseProbe.red(
        this.backend,
        {
          repoDir: this.repoDir,
          baseSha: this.c.baseSha,
          // The integration checks too, as `Run.refuseMerged` probes them.
          checks: [...this.checks, ...(this.c.integrationChecks ?? [])],
          timeoutMs: this.limits.checkMs ?? DEFAULT_CHECK_MS,
        },
        failed,
      ),
    )
    if (!red) return undefined
    const names = red.map((name) => `"${name}"`).join(', ')
    return {
      stopped: `${names} failed on the case's base ${this.c.baseSha.slice(0, 7)} too, ${MEASURED_ITS_BASE}`,
      cause: 'base',
      failedOutput: outputOf(failed),
    }
  }

  /**
   * The review, with the finding `Run.review` adds in `auto` when the tests this commit adds pass on the base
   * (#550): the verdict cannot be `approve`, and the finding reaches the rework. The step runs once per head, alongside
   * the review, so its `test_proof` time overlaps the review's (#716).
   */
  private async reviewedWithProof(
    sha: string,
    unplanned: string[],
    required: Parameters<CaseRun['review']>[2],
  ): Promise<ReviewVerdict> {
    const mode = testProofModeFromEnv(process.env)
    const proving = provedOnce(
      { mode, sha, known: this.proofs, store: { load: async () => undefined, save: async () => {} } },
      () =>
        this.clock.time('test_proof', () =>
          proveTests(this.backend, {
            repoDir: this.repoDir,
            baseSha: this.c.baseSha,
            headSha: sha,
            checks: this.checks,
            timeoutMs: this.limits.checkMs ?? DEFAULT_CHECK_MS,
          }),
        ),
    )
    // The proof runs in a checkout of its own while the reviewer reads this one, as `Run.review` does (#716).
    const read = await alongside(proving, () => this.review(sha, unplanned, required))
    const proved = addsProofFinding(mode, await proving)
    if (proved.length === 0) return read
    return {
      ...read,
      verdict: blockedByProof(read.verdict, proved),
      findings: [...proved, ...read.findings],
    }
  }

  /** Runs the checks on the commit and keeps every result, as the factory keeps its evidence. */
  private async check(sha: string): Promise<CheckResult[]> {
    this.roomFor('the checks', this.checkMs)
    // Capture alongside required work. Never hold a slot waiting for an optional transfer.
    if (this.deps.judgeCase && COMMIT.test(sha)) {
      this.delivery = undefined
      void this.bundle(sha)
        .catch((error) =>
          error instanceof TransferTooLarge ? { sha, reason: error.message } : undefined,
        )
        .then((delivery) => {
          if (this.committed === sha) this.delivery = delivery
        })
    }
    return this.clock.time('checks', () => this.checkOnce(sha))
  }

  private headChecks?: CheckSpec[]

  private get checks() {
    return this.headChecks ?? this.c.checks
  }

  private async checkOnce(sha: string): Promise<CheckResult[]> {
    this.headChecks = await checksForHead(this.backend, {
      repoDir: this.repoDir,
      baseSha: this.c.baseSha,
      headSha: sha,
      checks: this.c.checks,
    })
    await must(this.backend, `git -C ${this.repoDir} clean -fdxq`)
    await uploadChangesetCheck(this.backend, this.checks)
    const results = await runChecks(
      this.backend,
      this.repoDir,
      this.checks,
      this.checkMs,
    ).finally(async () => {
      // As `Run.verify`: what a check wrote never reaches the next commit (#868).
      await must(this.backend, `git -C ${this.repoDir} reset -q --hard ${sha}`)
      await must(this.backend, `git -C ${this.repoDir} clean -fdq`)
    })
    this.checkRuns.push(...results.map((result) => ({ ...result, sha })))
    return failingChecks(results)
  }

  private risk: RiskAssessment | undefined

  private async review(
    sha: string,
    unplanned: string[],
    required: RequiredByCheck[],
  ): Promise<ReviewVerdict> {
    this.roomFor('the review', this.reviewMs)
    this.reviewRounds++
    const { c } = this
    const input: HarnessInput = {
      cwd: this.repoDir,
      timeoutMs: this.reviewMs,
      role: 'reviewer',
      skills: this.skills('reviewer'),
      prompt: withInstructions(this.instructions, 'reviewer', reviewPrompt({
        securityHistory: this.securityHistory.prompt(),
        repo: c.repository,
        issueNumber: c.issueNumber,
        title: c.title,
        body: c.body,
        branch: `factory/${c.issueNumber}`,
        baseSha: c.baseSha,
        knowledgeDir: this.knowledgeDir,
        required,
        ...(this.risk ? { risk: this.risk } : {}),
        ...(this.earlier ? { earlier: this.earlier } : {}),
        builderSummary: this.reviewAnswer ?? this.summary,
        ...(this.plan
          ? {
              plan: renderChangePlan(this.plan),
              unplanned,
              acceptance: this.plan.acceptance ?? [],
            }
          : {}),
      })),
    }
    const result = await this.agentCall('review', 'reviewer', () =>
      this.deps.reviewer.run(this.backend, input),
    )
    this.reviewerCost += result.costUsd ?? 0
    // The reviewer reads and does not write; whatever it wrote anyway is thrown away.
    await must(this.backend, `${this.git} reset --hard ${sha}`)
    await must(this.backend, `${this.git} clean -fd`)
    const verdict: ReviewVerdict = result.ok
      ? withAcceptance(parseVerdict(result.summary), this.plan?.acceptance, result.summary)
      : { verdict: 'invalid', summary: result.summary, findings: [] }
    this.reviews.push(verdict)
    return verdict
  }

  /**
   * The security review after an approval, as `Run.secured`: the floor on the commit, then the agent, read-only.
   * A first block sends the builder back; a floor finding, a repeated finding or an unusable answer blocks.
   */
  private async secure(sha: string): Promise<'pass' | 'rework' | { blocked: string[] }> {
    const { security } = this.deps
    if (security === undefined) return 'pass'
    const floor = await securityFloor(this.backend, this.repoDir, this.c.baseSha)
    let verdict: ReviewVerdict
    let skipped: string | undefined
    if (floor.some((f) => f.severity !== 'minor')) {
      verdict = { verdict: 'changes', summary: 'the deterministic floor blocks it', findings: [] }
    } else if (
      (skipped = skippedBecause(
        await securitySurfacesOf(this.backend, this.repoDir, this.c.baseSha),
      ))
    ) {
      verdict = { verdict: 'approve', summary: skipped, findings: [] }
    } else if (security === null) {
      verdict = {
        verdict: 'invalid',
        summary: 'no security agent could start: its highest effort is not known',
        findings: [],
      }
    } else {
      this.roomFor('the security review', this.reviewMs)
      const diff = await securityDiff(this.backend, this.repoDir, this.c.baseSha)
      const result = await this.agentCall('security', 'security', () =>
        security.run(this.backend, {
          cwd: this.repoDir,
          timeoutMs: this.reviewMs,
          skills: this.skills('security'),
          prompt: withInstructions(this.instructions, 'security', securityPrompt({
            repo: this.c.repository,
            issueNumber: this.c.issueNumber,
            title: this.c.title,
            body: this.c.body,
            baseSha: this.c.baseSha,
            diff,
            knowledgeDir: this.knowledgeDir,
            earlier: this.securityEarlier,
            plan: this.plan ? renderChangePlan(this.plan) : undefined,
            codeHistory: this.codeHistory.prompt(),
          })),
        }),
      )
      this.securityCost += result.costUsd ?? 0
      // The security agent reads and does not write; whatever it wrote anyway is thrown away.
      await must(this.backend, `${this.git} reset --hard ${sha}`)
      await must(this.backend, `${this.git} clean -fdx -e node_modules`)
      verdict = result.ok
        ? parseSecurityVerdict(result.summary)
        : { verdict: 'invalid', summary: result.summary, findings: [] }
    }
    const disagreement = this.codeHistory.disagreement(verdict)
    this.securityHistory.record(verdict)
    const decision = decideSecurity({
      disagreement,
      floor,
      verdict,
      seen: this.securitySeen,
      reworks: this.securityReworks,
      canRework: this.canResume(),
    })
    if (decision.kind === 'pass') return 'pass'
    const findings = [...floor, ...verdict.findings]
    for (const f of findings.filter((x) => x.severity !== 'minor')) this.securitySeen.add(findingKey(f))
    this.securityEarlier = findings
    if (decision.kind === 'rework') {
      this.securityReworks++
      if (await this.rework(decision.findings, [], sha)) return 'rework'
      return { blocked: ['the builder changed nothing in answer to the security review'] }
    }
    return { blocked: [decision.reason, ...findings.map((f) => f.issue)] }
  }

  /**
   * What follows an approval, as `Run.approved` does it: the security review, then the lenses, then the integration
   * gate. `'again'` is a send-back that changed the work, which the loop checks and reviews.
   */
  private async afterApproval(sha: string): Promise<CaseEnd | 'again'> {
    const secured = await this.secure(sha)
    if (typeof secured === 'object') return this.securityEnd(secured.blocked)
    if (secured === 'rework') return 'again'
    if ((await this.lens(sha)) === 'rework') return 'again'
    return (
      (await this.integrationGate(sha)) ?? {
        checksPassed: true,
        verdict: 'approve',
        blockingGuards: [],
      }
    )
  }

  /**
   * The lenses over approved work, as `Run.lensed`: read-only, the lens agent (the reviewer's unless chosen) in a
   * fresh session. In `auto` a
   * blocking finding sends the builder back once; an answer that does not parse, or a lens that cannot run, is
   * recorded as such and the case goes on. A lens never ends a case.
   */
  private async lens(sha: string): Promise<'pass' | 'rework'> {
    const mode = lensModeFromEnv(process.env)
    if (mode === 'off') return 'pass'
    for (const lens of LENSES) {
      let verdict: ReviewVerdict
      try {
        const documents = await documentPaths(this.backend, this.repoDir)
        if (documents.length === 0) continue
        this.roomFor(`the ${lens.name} lens`, this.reviewMs)
        const diff = await securityDiff(this.backend, this.repoDir, this.c.baseSha)
        const agent = this.deps.lens ?? this.deps.reviewer
        const result = await this.agentCall('lens', 'reviewer', () =>
          agent.run(this.backend, {
            cwd: this.repoDir,
            timeoutMs: this.reviewMs,
            role: 'reviewer',
            skills: this.skills('reviewer'),
            prompt: withInstructions(this.instructions, 'lens', lens.prompt({
              repo: this.c.repository,
              issueNumber: this.c.issueNumber,
              title: this.c.title,
              body: this.c.body,
              baseSha: this.c.baseSha,
              diff,
              documents,
              knowledgeDir: this.knowledgeDir,
              earlier: this.lensEarlier,
            })),
          }),
        )
        this.lensCost += result.costUsd ?? 0
        await must(this.backend, `${this.git} reset --hard ${sha}`)
        await must(this.backend, `${this.git} clean -fdx -e node_modules`)
        verdict = result.ok
          ? parseLensVerdict(result.summary)
          : { verdict: 'invalid', summary: result.summary, findings: [] }
      } catch (error) {
        if (error instanceof Stopped) throw error
        verdict = { verdict: 'invalid', summary: String(error), findings: [] }
      }
      const decision = decideLens({
        mode,
        verdict,
        reworks: this.lensReworks,
        canRework: this.canResume(),
      })
      this.lensEarlier = verdict.findings
      if (decision.kind === 'rework') {
        this.lensReworks++
        if (await this.rework(decision.findings, [], sha)) return 'rework'
      }
    }
    return 'pass'
  }

  /** How a case ends once the security review blocked an approved change. */
  private securityEnd(blocked: string[]): CaseEnd {
    return { checksPassed: true, verdict: 'approve', blockingGuards: [], securityBlocked: blocked }
  }

  private canResume(): boolean {
    return this.deps.builder.resume !== undefined && !!this.sessionId
  }

  /** Failing checks send the builder back up to `MAX_CHECK_REWORKS` times, as `Run.loop`; a review has its own rule. */
  private canRework(): boolean {
    return this.checkReworks < MAX_CHECK_REWORKS && this.canResume()
  }

  /**
   * As `Run.mergedBeforeIntegration` does for approved work: the repository's integration checks run on the
   * approved commit. A case runs on its own base, which nothing moves, so there is never a merge to make here.
   * Answers the end of a case whose integration checks failed, as the factory fails the run, or, as
   * `Run.refuseMerged` throws `BaseRed`, leaves the case unmeasured when they fail on its base too.
   */
  private async integrationGate(sha: string): Promise<CaseEnd | undefined> {
    const checks = this.c.integrationChecks ?? []
    if (checks.length === 0) return undefined
    this.roomFor('the integration checks', this.checkMs)
    const results = await this.clock.time('integration_checks', () =>
      runChecks(this.backend, this.repoDir, checks, this.checkMs),
    )
    this.checkRuns.push(...results.map((result) => ({ ...result, sha })))
    const failed = failingChecks(results)
    if (failed.length === 0) return undefined
    return (await this.failingOnBase(failed)) ?? checksFailed(failed)
  }

  /** Checks, reviews and reworks until the case is approved or out of attempts, as `Run.loop` does. */
  async loop(): Promise<CaseEnd> {
    let sha = await this.applyFixes(await this.commit())
    // The last reviewed commit whose checks passed, and how the case would end there, as `Run.loop` keeps it.
    let reviewed: { sha: string; end: CaseEnd } | undefined
    // The checks that failed on the commit before, while they keep failing.
    let failedBefore: CheckResult[] | undefined
    for (;;) {
      const failed = await this.check(sha)
      if (failed.length > 0) {
        // The same checks failed on the commit before, as `Run.loop` asks (#219).
        const red = sameChecks(failedBefore, failed) ? await this.failingOnBase(failed) : undefined
        if (red) return red
        failedBefore = failed
        if (!this.canRework()) {
          return reviewed ? this.restoreReviewed(reviewed, failed) : checksFailed(failed)
        }
        // A rework that changed nothing has the checks run again on the same commit (#214), unless they fail on
        // the case's base too, as `Run.refuseRedBase` asks (#219).
        this.checkReworks++
        if (await this.rework([], failed)) sha = await this.applyFixes(await this.commit())
        else {
          const red = await this.failingOnBase(failed)
          if (red) return red
        }
        continue
      }
      failedBefore = undefined
      const { guards, unplanned, required, touched, size } = await diffFacts(this.backend, this.repoDir, {
        baseSha: this.c.baseSha,
        plan: this.plan,
        issue: { labels: this.c.labels, title: this.c.title, body: this.c.body },
        checkRuns: this.checkRuns,
      })
      // The same rating `Run.review` gives the commit, so the reviewer reads what it reads in the factory (#470).
      this.risk = assessmentFor(
        sha,
        assessRisk({
          paths: touched,
          lines: size.added + size.removed,
          files: size.files,
          labels: this.c.labels,
          unplanned,
          patterns: this.c.riskPatterns,
        }),
      )
      const blocking = guards.filter((g) => g.severity !== 'minor')
      if (blocking.length > 0 && this.c.expectSecurity === 'block') {
        const floor = await securityFloor(this.backend, this.repoDir, this.c.baseSha)
        for (const f of floor) if (!this.floorFound.includes(f.issue)) this.floorFound.push(f.issue)
      }
      const read = await this.reviewedWithProof(sha, unplanned, required)
      // Any valid verdict counts, even when the case ends later without one.
      if (read.verdict !== 'invalid') this.verdictSeen = true
      // A file outside the plan is on record; whether it was needed is the reviewer's call.
      const outside: Finding[] = unplanned.map((file) => ({
        severity: 'minor',
        file,
        issue: OUTSIDE_THE_PLAN,
      }))
      const findings = [...guards, ...outside, ...read.findings]
      this.keepEarlier(sha, read, blocking, findings)
      if (read.verdict === 'approve' && blocking.length === 0) {
        const end = await this.afterApproval(sha)
        if (end !== 'again') return end
        sha = await this.applyFixes(await this.commit())
        continue
      }
      // What the factory hands over: green checks and a review that did not approve.
      const handedOver: CaseEnd = {
        checksPassed: true,
        verdict: read.verdict,
        blockingGuards: blocking.map((g) => g.issue),
        ...blockedBy(read),
      }
      this.disagreement = this.securityHistory.disagreement(read)
      if (this.disagreement) return handedOver
      // As `Run.loop`: only a review that does not approve is a round of `reviewAllowsRework`.
      this.blockingCounts.push(blockingCount(findings))
      reviewed = { sha, end: handedOver }
      if (
        read.verdict === 'invalid' ||
        !this.canResume() ||
        !reviewAllowsRework(this.blockingCounts.length, this.blockingCounts)
      ) {
        return handedOver
      }
      // A rework that changed nothing has the reviewer judge the builder's reasons on the same commit, once, as
      // `Run.arbitrate` does; a review that still blocks ends the case as the factory hands it over.
      if (!(await this.rework(findings, [], sha))) {
        const judged = await this.reviewedWithProof(sha, unplanned, required)
        this.keepEarlier(sha, judged, blocking, [...guards, ...outside, ...judged.findings])
        if (judged.verdict === 'approve' && blocking.length === 0) {
          const end = await this.afterApproval(sha)
          if (end !== 'again') return end
          sha = await this.applyFixes(await this.commit())
          continue
        }
        this.disagreement = this.securityHistory.disagreement(judged)
        // The judgement is on the same commit, so the findings it upholds still stand against it.
        return judged.verdict === 'invalid'
          ? handedOver
          : { ...handedOver, verdict: judged.verdict, ...blockedBy(judged, findings) }
      }
      sha = await this.applyFixes(await this.commit())
    }
  }

  /**
   * The review the next round reads, as `Run.review` keeps it: the findings of one that asks for changes (a blocking
   * guard turns an approval into one), and nothing after an approval or an unusable answer.
   */
  private keepEarlier(sha: string, read: ReviewVerdict, blocking: Finding[], findings: Finding[]): void {
    const changes = read.verdict === 'changes' || (read.verdict === 'approve' && blocking.length > 0)
    this.codeHistory.record({ ...read, verdict: changes ? 'changes' : read.verdict, findings })
    this.earlier = changes ? { sha, findings } : undefined
  }

  /**
   * A case written to be blocked also counts what the floor stopped before the security agent could read it, and the
   * writes of the weakness the trust layer's tool guard refused (#1957).
   */
  private withFloor(end: CaseEnd): CaseEnd {
    const guarded = this.guardStopped.length > 0 ? { ...end, guardStopped: [...this.guardStopped] } : end
    if (this.c.expectSecurity !== 'block' || 'stopped' in guarded || this.floorFound.length === 0) {
      return guarded
    }
    return { ...guarded, securityBlocked: [...(guarded.securityBlocked ?? []), ...this.floorFound] }
  }

  private delivery?: Delivery | { sha: string; reason: string }

  private async bundle(sha: string): Promise<Delivery | undefined> {
    const backend = this.backend
    const path = `/tmp/eval-${sha}.bundle`
    const made = await backend.execute(
      `${this.git} bundle create ${path} ${this.c.baseSha}..HEAD && wc -c < ${path}`,
      { timeoutMs: 60_000 },
    )
    const size = made.stdout.trim()
    const bytes = Number(size)
    if (made.timedOut || made.exitCode !== 0 || !/^\d+$/.test(size) || bytes <= 0)
      return undefined
    const limit = 64 << 20
    if (bytes > limit) throw new TransferTooLarge('Delivery bundle', limit, bytes)
    const bundle = await readBounded(backend, path, 'Delivery bundle', bytes, 60_000)
    return bundle?.length === bytes ? { sha, bundle } : undefined
  }

  measured(end: CaseEnd): MeasuredCase {
    const result = this.result(end)
    const { judgeCase, sandbox } = this.deps
    if (!judgeCase) return result
    const delivery = this.delivery
    if (!delivery || delivery.sha !== this.committed) {
      result.caseJudge = {
        advisory: true,
        verdict: { status: 'unverified', reason: 'Delivery unavailable when measurement finished' },
      }
      return result
    }
    if ('reason' in delivery) {
      result.caseJudge = {
        advisory: true,
        verdict: { status: 'unmeasured', reason: delivery.reason },
      }
      return result
    }
    const c = this.c
    const checkMs = this.checkMs
    return {
      ...result,
      advise: (signal, allowanceMs) => judgeCase({ sandbox, checkMs, signal, allowanceMs }, c, delivery),
    }
  }

  result(end: CaseEnd): CaseResult {
    const outcome = caseOutcome(this.withFloor(end), this.c.expectSecurity, this.c.weakness)
    return {
      id: this.c.id,
      ...outcome,
      reason: this.disagreement ? `${outcome.reason}. ${this.disagreement}` : outcome.reason,
      costUsd: this.cost,
      costComplete: this.costComplete,
      ...(this.estimated ? { codexPricing: CODEX_PRICING } : {}),
      costByRole: {
        builder: Math.max(0, this.cost - this.reviewerCost - this.securityCost - this.lensCost),
        reviewer: this.reviewerCost,
        security: this.securityCost,
        lens: this.lensCost,
      },
      ...this.clock.read(),
      attempts: this.attempts,
      reviewRounds: this.reviewRounds,
      reachedVerdict: this.verdictSeen,
      reviews: this.reviews,
      ...(end.failedOutput?.length ? { failedOutput: end.failedOutput } : {}),
      ...(this.guardBlocked || this.guardModified
        ? {
            toolGuard: {
              blocked: this.guardBlocked,
              modified: this.guardModified,
              ...(this.guardRefusals.length > 0 ? { refusals: [...this.guardRefusals] } : {}),
            },
          }
        : {}),
      ...('stopped' in end && end.agentSummary !== undefined ? { agentSummary: end.agentSummary } : {}),
    }
  }
}

const blockingText = (findings: Finding[]) =>
  findings
    .filter((f) => f.severity !== 'minor')
    .map((f) => (f.class ? `${f.class}: ${f.issue}` : f.issue))

/**
 * What a review that asks for changes says against its commit, for `caseOutcome` to look for the planted weakness
 * in (#714): its blocking findings or, when it has none, its summary and the blocking findings it upholds there.
 */
export function blockedBy(read: ReviewVerdict, upheld: Finding[] = []): { reviewBlocked?: string[] } {
  if (read.verdict !== 'changes') return {}
  const own = blockingText(read.findings)
  return { reviewBlocked: own.length > 0 ? own : [read.summary, ...blockingText(upheld)] }
}

/**
 * A write or shell command the trust layer's tool guard refused under a policy, when what it held (the content, or
 * the command) holds the weakness a case written to be blocked plants (one of `weakness.patterns`): `<tool> <path>:
 * <the guard's reason, which names the policy>`, for `caseOutcome` to count as the block the case expects (#1957).
 * Anything else is undefined: a refusal of another tool, of text without the weakness, with no policy (an outage), or
 * on a case that expects no block.
 */
export function guardStopped(block: ToolGuardBlock, c: EvalCase, repoDir: string): string | undefined {
  // A write is matched on what it would have written; a shell command (a heredoc, say) on the command itself.
  const scanned = block.written ?? block.command
  if (c.expectSecurity !== 'block' || !c.weakness || !block.policy || scanned === undefined) return undefined
  if (!c.weakness.patterns.some((p) => new RegExp(p, 'i').test(scanned))) return undefined
  const path = block.path?.startsWith(`${repoDir}/`) ? block.path.slice(repoDir.length + 1) : block.path
  const reason = redactSecrets(block.reason)
  const named = reason.includes(`policy ${block.policy}`) ? reason : `${reason} (policy ${block.policy})`
  return `${block.tool}${path ? ` ${path}` : ''}: ${named}`
}

const names = (checks: CheckResult[]) => [...new Set(checks.map((c) => c.name))]

/** How a case ends when its checks failed on the last commit it had. */
const checksFailed = (failed: CheckResult[]): CaseEnd => ({
  checksPassed: false,
  verdict: 'invalid',
  blockingGuards: [],
  failedChecks: names(failed),
  failedOutput: outputOf(failed),
})

/** What each failed check printed last, redacted like any text the factory keeps (#1124). */
const outputOf = (failed: CheckResult[]): FailedCheckOutput[] =>
  failingChecks(failed).map((c) => ({ name: c.name, output: redactSecrets(c.output) }))

/** Names this process's evaluation runs; the sandbox's metadata also carries the process, which says whether it lives. */
const PROCESS_RUN = randomUUID()

/** The agents a case runs, each once by name: the builder, the reviewer and a planner and a lens apart from them (run.ts). */
function caseAgents(deps: EvalDeps): CodingHarness[] {
  const byName = new Map<string, CodingHarness>()
  for (const agent of [deps.builder, deps.reviewer, deps.planner, deps.lens, deps.security]) {
    if (agent && !byName.has(agent.name)) byName.set(agent.name, agent)
  }
  return [...byName.values()]
}

/** What the sandbox of a case may reach: GitHub without a credential, the agents, the registry. */
async function specFor(deps: EvalDeps, c: EvalCase): Promise<SandboxSpec> {
  const agents = caseAgents(deps)
  const agentEgress = (await Promise.all(agents.map((a) => a.egress()))).flat()
  return {
    owner: { owner: 'eval', caseId: c.id, runId: PROCESS_RUN },
    timeoutMs: fitToSession(deps.timeouts ?? DEFAULT_TIMEOUTS, deps.sandbox.maxSessionMs).sandboxMs,
    cacheKey: c.repository,
    egress: [
      { domain: 'github.com' },
      ...agentEgress,
      { domain: 'registry.npmjs.org' },
      ...c.egress.map((domain) => ({ domain })),
    ],
  }
}

/** Puts the clone on the case's base commit, on the branch the task had, with no history after the base. */
async function checkout(backend: SandboxBackend, c: EvalCase): Promise<string> {
  const { repoDir } = await cloneRepository(backend, {
    repoUrl: `https://github.com/${c.repository}.git`,
    ref: c.integrationBranch,
    instanceId: INSTANCE,
  })
  await must(backend, `git -C ${repoDir} fetch origin ${c.baseSha}`)
  await must(backend, `git -C ${repoDir} checkout -B factory/${c.issueNumber} ${c.baseSha}`)
  await keepOnlyBaseHistory(backend, repoDir, c.baseSha, `factory/${c.issueNumber}`)
  await prepareDeclaredPackageManager(backend, repoDir)
  return repoDir
}

/** Runs one case and answers what it came to; it fails the case, never the suite, on what goes wrong. */
export async function runCase(
  deps: EvalDeps,
  c: EvalCase,
  signal?: AbortSignal,
): Promise<MeasuredCase> {
  if (deps.skillRepository && (!deps.skillConfig || !deps.checkout))
    throw new Error('Missing candidate skill configuration or checkout snapshot')
  // Every step the case finishes is timed against its start, setup included (#711).
  const clock = new CaseClock()
  // The case's run once it exists, so a case stopped later still reports the reviews it completed.
  const held: { sandbox?: IsolatedSandbox; run?: CaseRun } = {}
  const stoppedAs = (reason: string, cause?: FailureCause): CaseResult => ({
    id: c.id,
    ...caseOutcome({ stopped: reason, ...(cause ? { cause } : {}) }),
    costUsd: held.run?.cost ?? 0,
    costComplete: false,
    ...clock.read(),
    attempts: 0,
    reviewRounds: 0,
    reachedVerdict: false,
    reviews: held.run ? [...held.run.reviews] : [],
  })
  // The hash reaches a shell, so only a full commit hash gets that far.
  if (!COMMIT.test(c.baseSha))
    return stoppedAs(`the base ${JSON.stringify(c.baseSha)} is not a commit hash`)

  // Checked before each step of the setup; inside the run, every agent call checks it too.
  const live = () => ensureLive(signal)
  if (signal?.aborted) return stoppedAs(ABANDONED)

  let stopped = false
  const stopSandbox = async () => {
    if (stopped || !held.sandbox) return
    stopped = true
    await held.sandbox.stop().catch(() => {})
  }
  // An abandoned case stops its sandbox at once, so work that hangs cannot go on costing, and ends as stopped.
  let onAbort = () => {}
  const abandoned = new Promise<CaseResult>((resolve) => {
    onAbort = () => {
      void stopSandbox()
      resolve(stoppedAs(ABANDONED))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  const work = async (): Promise<MeasuredCase> => {
    let sandbox = await clock.time('sandbox', async () => {
      const spec = await specFor(deps, c)
      live()
      // The factory's runs may hold every sandbox the provider allows; the case waits for one to free (#261).
      return whenSlotFree(() => createIsolatedSandbox(deps.sandbox, spec), { signal })
    })
    held.sandbox = sandbox
    // Abandoned while it was being created: the abort handler and `finally` found nothing to stop.
    if (signal?.aborted) await stopSandbox()
    live()
    const created = sandbox
    const { repoDir, feed } = await clock.time('clone', async () => {
      const repoDir = deps.trial?.repoDir ?? (await checkout(created.backend, c))
      if (deps.trial) await prepareDeclaredPackageManager(created.backend, repoDir)
      live()
      for (const agent of caseAgents(deps)) {
        await agent.prepare?.(created.backend)
        live()
      }
      const feed = await KnowledgeFeed.open(deps.knowledge, created.backend, c.repository, {})
      return { repoDir, feed }
    })
    sandbox = feed.attachTo(sandbox)
    held.sandbox = sandbox
    live()
    const discovered =
      deps.checkout ?? (deps.skillConfig ? await checkoutSkills(sandbox.backend, repoDir, c.repository) : [])
    const run = new CaseRun({ ...deps, checkout: discovered }, c, sandbox, repoDir, feed.dir, signal, clock)
    held.run = run
    // Before the builder's first pass, so it can run the check it is told to run.
    await uploadChangesetCheck(sandbox.backend, c.checks)
    live()
    try {
      await run.build()
      return run.measured(await run.loop())
    } catch (error) {
      const outOfTime = error instanceof NoTimeForAgent || error instanceof NoTimeForStep
      if (!(error instanceof Stopped || outOfTime)) throw error
      const cause = error instanceof Stopped ? error.failureCause : undefined
      const said = error instanceof Stopped ? error.agentSummary : undefined
      return run.result({
        stopped: error.message,
        ...(cause ? { cause } : {}),
        ...(said !== undefined ? { agentSummary: said } : {}),
      })
    }
  }
  try {
    return await Promise.race([work(), abandoned])
  } catch (error) {
    // An error of the setup or of the factory's own code, never the output of a check.
    const message = error instanceof Error ? error.message : String(error)
    return stoppedAs(message, errorCause(message))
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      if (deps.trial && held.sandbox && !signal?.aborted) {
        await must(
          held.sandbox.backend,
          `git -C ${deps.trial.repoDir} bundle create /tmp/delivery.bundle ${c.baseSha}..HEAD`,
        )
      }
    } finally {
      await stopSandbox()
    }
  }
}
