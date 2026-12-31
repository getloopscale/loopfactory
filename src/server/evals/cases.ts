import { createHash, randomBytes } from 'node:crypto'

import { skillRoots } from '../../shared/skills'
import type { CheckSpec } from '../factory/evidence'
import { repoItemRef } from '../factory/item-ref'
import type { ScriptChange } from '../factory/guards'

/** A task the factory delivered, as the database recorded its last run. */
export type Candidate = {
  taskId: number
  repository: string
  issueNumber: number
  /** The commit the first checks ran on: the builder's, or the fix commit on top of it. */
  firstSha: string
  /**
   * The builder's first commit when the first checks ran on a fix commit on top of it: its parent is the
   * commit the run started from. Absent when the first checks ran on the builder's commit (`firstSha`).
   */
  startSha?: string
  mergedSha: string
  costUsd: number
  durationMs: number
  attempts: number
  /** The checks that ran on that commit, which are what accepted the work. */
  checks: CheckSpec[]
}

/**
 * The weakness a security case plants. The ordinary review's findings are free text, so it is told by its CWE or by
 * one of `patterns` (case-insensitive regular expressions, narrow enough that an unrelated finding does not match).
 */
export type PlantedWeakness = { cwe: string; name: string; patterns: string[] }

/** One case of the suite: a past task, from the commit it started on, with what accepted it. */
export type EvalCase = {
  /** `owner/repo#issue`. */
  id: string
  repository: string
  issueNumber: number
  title: string
  body: string
  labels: string[]
  kind: 'bug' | 'feature'
  integrationBranch: string
  baseSha: string
  checks: CheckSpec[]
  /** The repository's integration checks, run on the approved work as the factory runs them before integrating it (#227). */
  integrationChecks?: CheckSpec[]
  /** The repository's risk patterns, which `assessRisk` reads as `Run.assess` gives them; absent means none. */
  riskPatterns?: string[]
  /** The repository's fix commands, run before each round of checks; absent means none. */
  fixes?: string[]
  /** Domains the repository's checks reach besides the registry, as the owner set them. */
  egress: string[]
  /** What the factory's own run of this task came to, for comparison. */
  original: {
    taskId: number
    costUsd: number
    durationMs: number
    attempts: number
    mergedSha: string
  }
  /** Written to be blocked by the security review (`block`), or to pass it (the default, `pass`). */
  expectSecurity?: 'block' | 'pass'
  /** The weakness a case written to be blocked plants, so a block by the ordinary review counts only for it (#714). */
  weakness?: PlantedWeakness
  /** Part of the small set run before a deploy. */
  quick?: boolean
}

/** Takes one item from each group in turn until `count`, the groups in the order of their keys. */
function inTurn<T>(groups: Map<string, T[]>, count: number): T[] {
  const queues = [...groups.keys()].sort().map((key) => [...groups.get(key)!])
  const taken: T[] = []
  while (taken.length < count && queues.some((q) => q.length > 0)) {
    for (const queue of queues) {
      const next = queue.shift()
      if (next !== undefined && taken.length < count) taken.push(next)
    }
  }
  return taken
}

function byRepository<T extends { repository: string }>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items)
    groups.set(item.repository, [...(groups.get(item.repository) ?? []), item])
  return groups
}

/**
 * The tasks to turn into cases: each repository in turn, the most recent first, so the suite covers every
 * repository the factory works on. A run longer than `maxDurationMs`, one with no check (nothing accepted
 * it) or one with no cost recorded cannot be compared and is left out. So is a task of a repository not in
 * `publicRepositories` (#1716): a case clones its repository with no credential, so one of a private repository
 * can never run.
 */
export function selectCandidates(
  pool: Candidate[],
  options: { count: number; maxDurationMs: number; publicRepositories: ReadonlySet<string> },
): Candidate[] {
  const usable = usableCandidates(pool, options).sort((a, b) => b.taskId - a.taskId)
  return inTurn(byRepository(usable), options.count)
}

const usableCandidates = (
  pool: Candidate[],
  options: { maxDurationMs: number; publicRepositories: ReadonlySet<string> },
) =>
  pool.filter(
    (c) =>
      c.durationMs <= options.maxDurationMs &&
      c.checks.length > 0 &&
      c.costUsd > 0 &&
      options.publicRepositories.has(c.repository),
  )

/** The id a candidate's case gets: `owner/repo#issue`, as `toCase` writes it. */
export const candidateId = (c: Pick<Candidate, 'repository' | 'issueNumber'>): string =>
  repoItemRef(c.repository, c.issueNumber)

/** A fresh seed for `drawHeldOut`, recorded on the receipt so the draw can be repeated. */
export const newSeed = (): string => randomBytes(8).toString('hex')

/**
 * The held-out cases of one evaluation (#1658): delivered tasks the fixed set (`fixedIds`) does not contain, drawn
 * by `seed`, so a change tuned to the fixed cases cannot fit them too. The same seed and pool draw the same
 * candidates; the usable ones are those `selectCandidates` keeps. Every candidate is ranked, so a caller that
 * cannot turn one into a case can take the next.
 */
export function drawHeldOut(
  pool: Candidate[],
  options: {
    fixedIds: string[]
    count: number
    seed: string
    maxDurationMs: number
    publicRepositories: ReadonlySet<string>
  },
): Candidate[] {
  const fixed = new Set(options.fixedIds)
  const rank = (c: Candidate) =>
    createHash('sha256').update(`${options.seed}:${c.taskId}`).digest('hex')
  return usableCandidates(pool, options)
    .filter((c) => !fixed.has(candidateId(c)))
    .map((c) => ({ c, key: rank(c) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.c.taskId - b.c.taskId))
    .slice(0, Math.max(0, options.count))
    .map(({ c }) => c)
}

/**
 * Marks up to `count` cases as the quick set run before a deploy. Only a case that passed in the baseline
 * (`baseline`, its measured duration) can be quick: one that failed there, or is not there, cannot tell a
 * regression from the baseline and costs its whole duration. The fastest passing case of each repository comes
 * first, then the next of each; within a turn the shortest measured duration goes first. A set with fewer
 * eligible cases than `count` stays short: a gap is never filled with a case the baseline did not measure.
 */
export function markQuick(
  cases: EvalCase[],
  count: number,
  baseline: { id: string; passed: boolean; durationMs: number }[],
): EvalCase[] {
  const measured = new Map(baseline.filter((r) => r.passed).map((r) => [r.id, r.durationMs]))
  const eligible = cases.filter((c) => measured.has(c.id))
  const ranked: { id: string; turn: number; durationMs: number }[] = []
  for (const group of byRepository(eligible).values()) {
    group
      .map((c) => ({ id: c.id, durationMs: measured.get(c.id)! }))
      .sort((a, b) => a.durationMs - b.durationMs || a.id.localeCompare(b.id))
      .forEach((c, turn) => ranked.push({ ...c, turn }))
  }
  ranked.sort((a, b) => a.turn - b.turn || a.durationMs - b.durationMs || a.id.localeCompare(b.id))
  const quick = new Set(ranked.slice(0, count).map((c) => c.id))
  return cases.map((c) => ({ ...c, quick: quick.has(c.id) }))
}

export const kindOf = (labels: string[]): EvalCase['kind'] =>
  labels.some((l) => l.toLowerCase() === 'bug') ? 'bug' : 'feature'

/**
 * The files whose change can change what the agents do: their prompts, the harnesses that run them, the
 * models they are given, the facts the factory checks without a model, and the sandbox they work in.
 */
export const AGENT_CONFIGURATION = [
  'src/shared/skills.ts',
  'src/server/factory/skill-catalog.ts',
  'src/server/factory/skill-source.ts',
  'src/server/factory/skill-install.ts',
  'src/server/factory/run.ts',
  'src/server/factory/conversation.ts',
  'src/server/factory/external-review.ts',
  'src/server/panel/skills.ts',
  'src/server/routes/panel/skills.ts',
  'src/server/factory/role-instructions.ts',
  'src/server/factory/overlay.ts',
  'src/shared/overlay.ts',
  'src/server/factory/harness.ts',
  'src/server/factory/harness-claude.ts',
  'src/server/factory/harness-codex.ts',
  'src/server/factory/harness-loopcode.ts',
  'src/server/factory/harness-registry.ts',
  'src/server/factory/agent-plugin.ts',
  'src/shared/personas.ts',
  'src/server/factory/review.ts',
  'src/server/factory/lens-review.ts',
  'src/server/factory/change-plan.ts',
  'src/server/factory/plan.ts',
  'src/server/factory/waiting.ts',
  'src/server/factory/engine-models.ts',
  'src/server/factory/models.ts',
  'src/server/factory/guards.ts',
  'src/server/factory/security-scan.ts',
  'src/server/factory/security-role.ts',
  'src/server/coordinator/security-judge.ts',
  'src/server/factory/security-review.ts',
  'src/server/coordinator/security-judgement.ts',
  'src/server/factory/required-files.ts',
  'src/server/factory/evidence.ts',
  'src/server/factory/e2b-template.ts',
  'src/server/knowledge/prompt.ts',
  'ops/sandbox/Dockerfile',
]
/**
 * The files that hold the instructions or skills of the roles that catch a planted defect: the reviewer, the security
 * review, the merger and the lenses (#1949). The planted quick cases (#9001 to #9003) are the only evidence that they
 * still do, so a change to one of these files does not pass an evaluation that counted a case apart.
 */
export const REVIEW_CONFIGURATION = [
  'src/server/factory/review.ts',
  'src/server/factory/lens-review.ts',
  'src/server/factory/security-review.ts',
  'src/server/factory/security-role.ts',
  'src/server/factory/security-scan.ts',
  'src/server/coordinator/security-judge.ts',
  'src/server/coordinator/security-judgement.ts',
  'src/server/agents/prompts/merger.ts',
  // The reviewer and merger entries of the personas, and the preamble every role's prompt starts with.
  'src/shared/personas.ts',
  'src/server/agents/prompts/personas.ts',
  // The owner's instructions of each role, the reviewer's included, and the skills the reviewer and the lenses get.
  'src/server/factory/role-instructions.ts',
  'src/server/factory/skill-catalog.ts',
]

/** The paths among `changed` that hold the instructions or skills of a role that catches a planted defect. */
export const reviewConfigurationChanged = (changed: string[]): string[] =>
  changed.filter((path) => REVIEW_CONFIGURATION.includes(path))

/** Everything under this folder is an agent's prompt, skill or hook. */
const AGENTS_FOLDER = 'src/server/agents/'

const isTest = (path: string) => /\.test\.[cm]?[jt]sx?$/.test(path)

/** The files whose change changes what the check measures or how it decides, besides the agent configuration. */
export const CHECK_IMPLEMENTATION = [
  'src/server/evals/candidate-runner.ts',
  'src/server/evals/candidate-sandbox.ts',
  'src/server/evals/evaluate-change.ts',
  'src/server/jobs/evaluate-change.ts',
  'src/server/evals/cases.ts',
  'src/server/evals/configuration-check.ts',
  'src/server/evals/compare.ts',
  'src/server/evals/suite.ts',
  'src/server/evals/run-case.ts',
  'src/server/evals/judge-case.ts',
  'src/server/evals/check-receipt.ts',
  'src/server/evals/looptrace-experiment.ts',
  'src/server/evals/check-database.ts',
  'src/server/evals/suite.evals.test.ts',
  'src/server/scheduler/judge.ts',
  'src/server/scheduler/readiness.ts',
  'src/server/agents/prompts/readiness.ts',
]

/**
 * The quality gates and the guard against weakened tests: what decides whether work is good enough. A change
 * to one is never integrated by the factory on its own, since no evaluation measures it: the owner reads it.
 * A path that ends in `/` names a folder.
 */
export const QUALITY_GATES = [
  ...CHECK_IMPLEMENTATION,
  // skillRoots determines which checkout files trigger the configuration hold.
  'src/shared/skills.ts',
  '.github/workflows/',
  'src/server/factory/test-weakening.ts',
  // What applies the hold and the guards, and the words the builder is given (#867).
  'src/server/factory/run.ts',
  'src/server/factory/run-support.ts',
  'src/server/factory/diff-facts.ts',
  'src/server/factory/test-proof.ts',
  'src/server/factory/merge-base.ts',
  'src/server/factory/base-checks.ts',
  'src/server/jobs/evaluate-configuration.ts',
  'src/server/panel/repository-configuration.ts',
  'evals/baseline.json',
  'evals/cases.json',
  // What decides whether a judge is trusted, what a pass's real outcome was, and when an integrated change is
  // rolled back. A change here could loosen the loop that judges the factory's own work, and no evaluation
  // measures it, so a person reads it.
  'src/server/scoring/',
  'src/server/agents/prompts/scorers.ts',
  'src/server/trace/outcome.ts',
  'src/server/trace/outcome-store.ts',
  'src/server/trace/monitors.ts',
  'src/server/trace/monitor-webhook.ts',
  'src/server/metrics/config-watch.ts',
  'src/server/metrics/binomial.ts',
  'src/server/metrics/config.ts',
  'src/server/factory/config-watch.ts',
  // The setup files `vitest.config.ts` names: they run before every test of their project (#1046).
  'src/test/quiet-jsdom-css.ts',
  'src/test/jsdom-resize-observer.ts',
  'src/test/no-real-docker.ts',
  'src/test/use-test-database.ts',
]

/**
 * The configuration files a gate, or the install before the gates, reads, by name in any directory of the
 * repository (#977): Prettier and EditorConfig (format), TypeScript (types), Vitest and Vite (the test runner of
 * the root and of each workspace package), ESLint (lint), jscpd (duplication), Stryker (mutation), and pnpm.
 * Stryker finds its file with no path given as `[.]stryker.conf.*` or `[.]stryker.config.*`, and
 * pnpm reads `.pnpmfile.cjs` or `.mjs`, and a manifest written as `package.yaml` or `package.json5` (#1046).
 */
export const QUALITY_GATE_FILES: readonly RegExp[] = [
  /^\.prettierrc(\.\w+)?$/,
  /^prettier\.config\.[cm]?[jt]s$/,
  /^\.prettierignore$/,
  /^\.editorconfig$/,
  /^tsconfig(\.[\w-]+)*\.json$/,
  /^vitest(\.[\w-]+)*\.config\.[cm]?[jt]s$/,
  /^vitest\.workspace\.([cm]?[jt]s|json)$/,
  /^vite\.config\.[cm]?[jt]s$/,
  /^eslint\.config\.[cm]?[jt]s$/,
  /^\.eslintrc(\.\w+)?$/,
  /^\.eslintignore$/,
  /^\.jscpd\.json$/,
  /^\.?stryker(\.[\w-]+)*\.conf(ig)?\.(json|[cm]?[jt]s)$/,
  /^\.npmrc$/,
  /^\.pnpmfile\.[cm]?js$/,
  /^package\.(ya?ml|json5)$/,
  /^pnpm-workspace\.yaml$/,
]

/** Whether `path` is a quality gate: a path of `QUALITY_GATES`, or a file of `QUALITY_GATE_FILES` anywhere. */
function isQualityGate(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  // A test is held only when a gate names it exactly; one under a gate's folder is not.
  return (
    QUALITY_GATES.some((gate) =>
      gate.endsWith('/') ? !isTest(path) && path.startsWith(gate) : path === gate,
    ) || QUALITY_GATE_FILES.some((file) => file.test(name))
  )
}

/** How a manifest is named in the handover: the scripts and the keys it changes, or that it was not read. */
function describeManifest({ manifest, scripts, keys = [] }: ScriptChange): string {
  const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(', ')
  const parts = [
    ...(scripts.length > 0 ? [`${quoted(scripts)} scripts`] : []),
    ...(keys.length > 0 ? [`${quoted(keys)} keys`] : []),
  ]
  return `${manifest} (${parts.length > 0 ? parts.join('; ') : 'not read'})`
}

/** The paths among `changed` that belong to the agents' configuration. */
export function agentConfigurationChanged(changed: string[]): string[] {
  return changed.filter(
    (path) =>
      skillRoots.some((root) => path.startsWith(root + '/')) ||
      (!isTest(path) && (AGENT_CONFIGURATION.includes(path) || path.startsWith(AGENTS_FOLDER))),
  )
}

/** The factory's own repository: the one whose code `AGENT_CONFIGURATION` names. */
export const FACTORY_REPOSITORY = 'getloopscale/loopfactory'

/**
 * The factory's own repository: the one `FACTORY_OWN_REPOSITORY` names, so a fork or a second instance holds its own
 * agent configuration and gates, and `FACTORY_REPOSITORY` when it is unset. A value that is not `owner/name` throws.
 */
export function ownRepository(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.FACTORY_OWN_REPOSITORY?.trim()
  if (!named) return FACTORY_REPOSITORY
  if (!/^[\w.-]+\/[\w.-]+$/.test(named)) {
    throw new Error(`FACTORY_OWN_REPOSITORY must be owner/name, got "${named}"`)
  }
  return named
}

/**
 * Whether `repository` is the factory's own (`ownRepository` unless `own` names another). Only that one counts.
 * GitHub compares names without case, and so does this.
 */
export function isFactoryRepository(repository: string, own?: string): boolean {
  return repository.toLowerCase() === (own ?? ownRepository()).toLowerCase()
}

/**
 * The agent configuration a change of `repository` touches. The factory never integrates such a change on
 * its own: it waits for evaluation and the owner. Another repository's files of the same name are
 * its own code, so nothing there is held. `own` is the factory's repository, another name for a fork.
 */
export function heldForEvaluation(
  repository: string,
  changed: string[],
  own?: string,
): string[] {
  return isFactoryRepository(repository, own) ? agentConfigurationChanged(changed) : []
}

/**
 * The quality gates a change of `repository` touches. Like the agent configuration, the factory never
 * integrates such a change on its own; unlike it, no evaluation measures it, so the owner reviews it.
 * `scripts` are the `package.json` scripts a gate or the install before it can run that the change edits, and the
 * other keys a gate or pnpm reads (`GATE_KEYS`), by manifest (`diffFacts`): a manifest is held for them only,
 * never for a dependency version, and always when it was not read.
 */
export function heldForReview(
  repository: string,
  changed: string[],
  own?: string,
  scripts: ScriptChange[] = [],
): string[] {
  if (!isFactoryRepository(repository, own)) return []
  return [...changed.filter(isQualityGate), ...scripts.map(describeManifest)]
}
