import { withProviderKeys } from './provider-keys'
import { claudeCodeHarness, claudeCredentialFromEnv, type ClaudeToolGuard } from './harness-claude'
import { codexCredentialFromEnv, codexHarness } from './harness-codex'
import { loopcodeCredentialFromEnv, loopcodeHarness } from './harness-loopcode'
import type { HarnessOptions } from './engine-models'
import type { CodingHarness } from './harness'
import { trustEgress, trustGuardUrl } from '../trust/contract'

/**
 * Every agent the factory can run, by name. Each is built on demand, so a missing credential only
 * matters to a task that asks for that agent. Adding an agent is one entry here and one file.
 */
export type HarnessRegistry = Record<string, (options?: HarnessOptions) => CodingHarness>

export const DEFAULT_HARNESS = 'claude-code'

/**
 * The agent that writes a task's change plan when the owner chose none. A plan written by another family of
 * models than the builder's is a second reading of the issue before any code exists; the owner can choose any
 * agent for the role, the builder's own included.
 */
export const DEFAULT_PLANNER = 'codex'

/**
 * The agents the factory prefers as reviewer when the owner chose none, in order. A review by another family of
 * models than the builder's is a second opinion; the same agent in a fresh session shares the builder's blind spots.
 */
export const REVIEWER_PREFERENCE: readonly string[] = ['codex', 'claude-code']

/** Whether an agent of the registry could start now: its credential is there. */
export function canStart(registry: HarnessRegistry, name: string): boolean {
  const build = registry[name]
  if (!build) return false
  try {
    build()
    return true
  } catch {
    // A missing credential is the answer here, not a failure: the caller falls back and the panel says why.
    return false
  }
}

/** The agent that plans when nothing chose one: the default planner when it can start, else the builder. */
export function defaultPlannerName(builder: string, ready: (name: string) => boolean): string {
  return ready(DEFAULT_PLANNER) ? DEFAULT_PLANNER : builder
}

/**
 * The agent that reviews when the owner chose none: the first of `REVIEWER_PREFERENCE` that is not the builder and
 * can start, else the builder itself, in a fresh session.
 */
export function defaultReviewerName(builder: string, ready: (name: string) => boolean): string {
  return REVIEWER_PREFERENCE.find((name) => name !== builder && ready(name)) ?? builder
}

/**
 * The trust layer's inline guard for Claude Code (#1957), or nothing with the trust layer off. Codex and LoopCode
 * get none: Codex's `PostToolUse` replaces only an MCP tool's output, and LoopCode runs a hook only once a person
 * approved its fingerprint, so neither can mask a built-in tool's output; the run records them as unguarded.
 */
export function toolGuardOf(env: NodeJS.ProcessEnv): ClaudeToolGuard | undefined {
  const url = trustGuardUrl(env)
  return url ? { url, egress: trustEgress(env) } : undefined
}

export function harnessRegistry(env: NodeJS.ProcessEnv = process.env): HarnessRegistry {
  return {
    'claude-code': (options) =>
      claudeCodeHarness(claudeCredentialFromEnv(withProviderKeys(env)), options, toolGuardOf(env)),
    codex: (options) => codexHarness(codexCredentialFromEnv(withProviderKeys(env)), {}, options),
    loopcode: (options) =>
      loopcodeHarness(loopcodeCredentialFromEnv(withProviderKeys(env)), options),
  }
}

/**
 * The agent for an issue: the one its `harness:<name>` label names (`reviewer:<name>` for the
 * reviewer), or the default. Two such labels
 * or an unknown name are refused, because running the wrong agent silently costs real money.
 */
export function pickHarness(
  registry: HarnessRegistry,
  fallback: string,
  labels: string[],
  role: 'harness' | 'reviewer' | 'planner' | 'merger' = 'harness',
  /** What to tell the agent that ends up chosen, which depends on which one it is. */
  optionsFor: (engine: string) => HarnessOptions | undefined = () => undefined,
): CodingHarness {
  const label = new RegExp(`^${role}:(.+)$`, 'i')
  const named = [...new Set(labels.flatMap((l) => label.exec(l)?.[1].trim().toLowerCase() ?? []))]
  if (named.length > 1) {
    throw new Error(`the issue names more than one ${role}: ${named.join(', ')}`)
  }
  const name = named[0] ?? fallback
  const build = registry[name]
  if (!build) {
    throw new Error(`unknown agent "${name}" (known: ${Object.keys(registry).join(', ')})`)
  }
  return build(optionsFor(name))
}

/**
 * The agent that writes a task's change plan, apart from the builder: a `planner:<name>` label, else the one
 * the owner configured, else the default planner when it can start. When that agent is the builder's, it is built
 * again with the planner's own model and effort (#1964), and Run still plans and builds in one session because the
 * two have the same name; with no model or effort for the planner it is nothing, and the builder plans. A configured
 * or labelled agent that is unknown is refused, as for the other roles; only the default falls back, because nobody
 * asked for it.
 */
export function plannerFor(
  registry: HarnessRegistry,
  choice: {
    configured?: string
    builder: string
    labels: string[]
    ready: (name: string) => boolean
    optionsFor?: (engine: string) => HarnessOptions | undefined
  },
): CodingHarness | undefined {
  const labelled = choice.labels.some((l) => /^planner:/i.test(l))
  const fallback = choice.configured || defaultPlannerName(choice.builder, choice.ready)
  const options = choice.optionsFor?.(choice.builder)
  const ownOptions = Boolean(options?.model || options?.effort)
  if (!labelled && fallback === choice.builder) {
    return ownOptions ? pickHarness(registry, fallback, [], 'planner', () => options) : undefined
  }
  const planner = pickHarness(registry, fallback, choice.labels, 'planner', choice.optionsFor)
  return planner.name === choice.builder && !ownOptions ? undefined : planner
}

/**
 * Whether the planner is the factory's own choice: no `planner:` label and no configured one. Only such a planner
 * hands its turn to the builder when its quota runs out (#1584); an agent someone chose waits for its quota.
 */
export function plannerIsDefault(configured: string | undefined, labels: string[]): boolean {
  return !configured && !labels.some((l) => /^planner:/i.test(l))
}

/** Why an agent the factory chose by itself was passed over: its quota is out until `reset`. */
export function quotaSkip(name: string, reset: string): string {
  return `Skipped ${name} because its quota is exhausted until ${reset}.`
}

export type ReviewerCandidate = { name: string; harness: () => CodingHarness }

/** Ready alternatives in preference order. Only the selected reviewer needs sandbox setup. */
export function automaticReviewers(
  registry: HarnessRegistry,
  choice: ReviewerChoice,
): ReviewerCandidate[] {
  if (choice.configured || choice.labels.some((label) => /^reviewer:/i.test(label))) return []
  return REVIEWER_PREFERENCE.filter((name) => name !== choice.builder && choice.ready(name)).map(
    (name) => {
      let agent: CodingHarness | undefined
      return {
        name,
        harness: () => (agent ??= pickHarness(registry, name, [], 'reviewer', choice.optionsFor)),
      }
    },
  )
}

export function availableReviewer(
  candidates: ReviewerCandidate[],
  builder: CodingHarness,
  quotas: ReadonlyMap<string, string>,
) {
  const skipped: string[] = []
  for (const candidate of candidates) {
    const reset = quotas.get(candidate.name)
    if (!reset) return { reviewer: candidate.harness(), reason: skipped.join(' ') }
    skipped.push(quotaSkip(candidate.name, reset))
  }
  return { reviewer: builder, reason: skipped.join(' ') }
}

type ReviewerChoice = {
  configured?: string
  builder: string
  labels: string[]
  ready: (name: string) => boolean
  optionsFor?: (engine: string) => HarnessOptions | undefined
}

/**
 * The agent that reviews a task: a `reviewer:<name>` label, else the one the owner configured, else
 * `defaultReviewerName`. Nothing when that is the builder's own agent and nobody asked for it, so the run reviews
 * with the builder's agent in a fresh session. A configured or labelled agent that is unknown is refused.
 */
export function reviewerFor(
  registry: HarnessRegistry,
  choice: ReviewerChoice,
): CodingHarness | undefined {
  const labelled = choice.labels.some((l) => /^reviewer:/i.test(l))
  const fallback = choice.configured || defaultReviewerName(choice.builder, choice.ready)
  if (!labelled && !choice.configured && fallback === choice.builder) return undefined
  return pickHarness(registry, fallback, choice.labels, 'reviewer', choice.optionsFor)
}
