import type { CheckSpec } from '../factory/evidence'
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
 * it) or one with no cost recorded cannot be compared and is left out.
 */
export function selectCandidates(
  pool: Candidate[],
  options: { count: number; maxDurationMs: number },
): Candidate[] {
  const usable = pool
    .filter((c) => c.durationMs <= options.maxDurationMs && c.checks.length > 0 && c.costUsd > 0)
    .sort((a, b) => b.taskId - a.taskId)
  return inTurn(byRepository(usable), options.count)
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

// The host selects the security reviewer before starting the candidate.
export const SECURITY_ROLE = 'src/server/factory/security-role.ts'

/**
 * The files whose change can change what the agents do: their prompts, the harnesses that run them, the
 * models they are given, the facts the factory checks without a model, and the sandbox they work in.
 */
export const AGENT_CONFIGURATION = [
  'src/server/factory/role-instructions.ts',
  'src/server/factory/deps.ts',
  'src/server/factory/harness.ts',
  'src/server/factory/harness-claude.ts',
  'src/server/factory/harness-codex.ts',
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
  SECURITY_ROLE,
  'src/server/coordinator/security-judge.ts',
  'src/server/factory/security-review.ts',
  'src/server/coordinator/security-judgement.ts',
  'src/server/factory/required-files.ts',
  'src/server/factory/evidence.ts',
  'src/server/factory/e2b-template.ts',
  'src/server/knowledge/prompt.ts',
  'ops/sandbox/Dockerfile',
]
/** Everything under this folder is an agent's prompt, skill or hook. */
const AGENTS_FOLDER = 'src/server/agents/'

const isTest = (path: string) => /\.test\.[cm]?[jt]sx?$/.test(path)

/** The files whose change changes what the check measures or how it decides, besides the agent configuration. */
export const CHECK_IMPLEMENTATION = [
  'src/server/evals/configuration-check.ts',
  'src/server/factory/guards.ts',
  'src/server/factory/deps.ts',
  'src/server/factory/harness-registry.ts',
  'src/server/factory/engine-models.ts',
  'src/server/factory/repo-config.ts',
  'src/server/factory/settings.ts',
  'src/server/factory/assistant.ts',
  'src/server/evals/candidate.ts',
  'src/server/evals/check-inputs.ts',
  'src/server/evals/evaluation.ts',
  'src/server/evals/evaluation-sandbox.ts',
  'src/server/evals/evaluation-usage.ts',
  'src/server/evals/judge-case.ts',
  'src/server/factory/evaluate-change.ts',
  'src/server/factory/transitions.ts',
  'src/server/jobs/evaluate-change.ts',
  'src/server/jobs/merge-task.ts',
  'src/server/factory/merge-task.ts',
  'src/server/factory/integration.ts',
  'src/server/factory/approval-handoff.ts',
  'src/server/evals/cases.ts',
  'src/server/evals/compare.ts',
  'src/server/evals/suite.ts',
  'src/server/evals/run-case.ts',
  'src/server/evals/check-receipt.ts',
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
// An already-built sandbox cannot prove a change to its own image.
export const IMAGE_INPUTS = ['ops/sandbox/Dockerfile', 'src/server/factory/e2b-template.ts']
export const QUALITY_GATES = [
  ...IMAGE_INPUTS,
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
      !isTest(path) && (AGENT_CONFIGURATION.includes(path) || path.startsWith(AGENTS_FOLDER)),
  )
}

/** The factory's own repository: the one whose code `AGENT_CONFIGURATION` names. */
export const FACTORY_REPOSITORY = 'getloopscale/loopfactory'

/**
 * The names the factory's repository had before. A task recorded under one of them is still the factory's own
 * work, so a rename never opens a way to integrate a change to the agents or the gates.
 */
export const FORMER_FACTORY_REPOSITORIES = [
  'paulohenriquevn/aifactory',
  // Renamed on 2026-12-15 (#1172). Written in two pieces so that `git grep` finds the whole name only in history.
  ['getloopscale', 'aifactory'].join('/'),
]

/**
 * Whether `repository` is the factory's own. With no `own` it is the factory's name now or any name it had;
 * a fork names its `own`, and then only that one counts. GitHub compares names without case, and so does this.
 */
export function isFactoryRepository(repository: string, own?: string): boolean {
  const name = repository.toLowerCase()
  if (own !== undefined) return name === own.toLowerCase()
  return [FACTORY_REPOSITORY, ...FORMER_FACTORY_REPOSITORIES].some((n) => n.toLowerCase() === name)
}

/**
 * The agent configuration a change of `repository` touches. Automatic integration requires a trusted
 * evaluation pass. Another repository's files of the same name are
 * its own code, so nothing there is held. `own` is the factory's repository, another name for a fork.
 */
export function heldForEvaluation(repository: string, changed: string[], own?: string): string[] {
  return isFactoryRepository(repository, own) ? agentConfigurationChanged(changed) : []
}

/**
 * The quality gates a change of `repository` touches. Only a person can approve a change to a gate.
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
  const protectedPaths = changed.filter(
    (path) => isQualityGate(path) || CHECK_IMPLEMENTATION.includes(path) || path === SECURITY_ROLE,
  )
  return [...protectedPaths, ...scripts.map(describeManifest)]
}
