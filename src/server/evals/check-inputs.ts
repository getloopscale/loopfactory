import { isDeepStrictEqual } from 'node:util'
import type { CodingHarness } from '../factory/harness'
import {
  canStart,
  DEFAULT_HARNESS,
  harnessRegistry,
  pickHarness,
  plannerFor,
  reviewerFor,
} from '../factory/harness-registry'
import { engineModels, optionsFor } from '../factory/engine-models'
import { securityEfforts, securityOptions } from '../factory/security-role'
import type { RunTaskDeps } from '../factory/run-task'
import { testProofModeFromEnv } from '../factory/test-proof'
import { lensModeFromEnv } from '../factory/lens-review'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import { resolveTimeouts } from '../factory/run-limit'
import { labelsWithRepoChoice, loadRepoConfig } from '../factory/repo-config'
import { effectiveEnv } from '../factory/settings'
import { modelReadinessJudge } from '../scheduler/judge'
import { parseReadiness, readinessMessage } from '../scheduler/readiness'
import type { KnowledgeSource } from '../knowledge/source'
import { getDb } from '../db'
import { factoryDeps, lensFor } from '../factory/deps'
import { agentSetup } from './suite'
import type { EvalCase } from './cases'
const env = process.env

type AgentChoices = Pick<RunTaskDeps, 'harness' | 'reviewer' | 'security' | 'planner' | 'lens'>
/** The agents `factoryDeps` picks, from public settings alone: the host resolves a
 * candidate's roles without the factory's credentials, database or App. A test
 * holds the two to the same choice. */
export function agentChoices(env: NodeJS.ProcessEnv): AgentChoices {
  const registry = harnessRegistry(env)
  const fallback = env.FACTORY_HARNESS || DEFAULT_HARNESS
  return {
    harness: (labels) =>
      pickHarness(registry, fallback, labels, 'harness', (engine) =>
        optionsFor(env, 'builder', engine),
      ),
    reviewer: (labels, builder) =>
      reviewerFor(registry, {
        configured: env.FACTORY_REVIEWER,
        builder,
        labels,
        ready: (name) => canStart(registry, name),
        optionsFor: (engine) => optionsFor(env, 'reviewer', engine),
      }),
    security: () => {
      const name = env.FACTORY_SECURITY || fallback
      const build = registry[name]
      if (!build) return undefined
      const { model } = optionsFor(env, 'security', name)
      const options = securityOptions(securityEfforts(engineModels(env)[name], model), { model })
      return options ? build(options) : undefined
    },
    planner: (labels, builder) =>
      plannerFor(registry, {
        configured: env.FACTORY_PLANNER,
        builder,
        labels,
        ready: (name) => canStart(registry, name),
        optionsFor: (engine) => optionsFor(env, 'planner', engine),
      }),
    lens: (reviewer) => lensFor(registry, env, reviewer),
  }
}
/** The factory's agents and sandbox, with a knowledge base that records no delivery in the database. */
export async function evalDeps(repository: string, issueLabels: string[]) {
  // The environment a task's run reads (job-deps.ts): the agents and models the owner chose in the panel win.
  const source = await effectiveEnv(getDb(), env)
  const deps = factoryDeps(source)
  // The agents a task of this repository gets: the issue's labels, then the owner's choice for the repository.
  const config = await loadRepoConfig(getDb(), repository)
  const labels = labelsWithRepoChoice(issueLabels, config)
  const roles = choose(deps, labels)
  const knowledge: KnowledgeSource | undefined = deps.knowledge && {
    ...deps.knowledge,
    delivered: async () => {},
  }
  return {
    sandbox: deps.sandbox,
    ...roles,
    ...caseModes(source),
    author: deps.author,
    knowledge,
    // The time a task of this repository gets: the owner's limit, else the default.
    timeouts: resolveTimeouts(DEFAULT_TIMEOUTS, config.runLimitMs),
  }
}

function choose(deps: AgentChoices, labels: string[]) {
  const builder = typeof deps.harness === 'function' ? deps.harness(labels) : deps.harness
  const chosen =
    typeof deps.reviewer === 'function' ? deps.reviewer(labels, builder.name) : deps.reviewer
  const planner = deps.planner?.(labels, builder.name)
  // `null` is a security agent that could not start: every approval is then blocked, as in `Run`.
  const security = deps.security ? (deps.security(labels) ?? null) : undefined
  const reviewer = chosen ?? builder
  // The lens the factory would run for this task: the reviewer's agent unless one is chosen (#701).
  const lens = deps.lens?.(reviewer.name)
  return {
    builder,
    reviewer,
    ...(planner ? { planner } : {}),
    ...(lens ? { lens } : {}),
    ...(security !== undefined ? { security } : {}),
  }
}

function caseModes(source: NodeJS.ProcessEnv) {
  return { testProofMode: testProofModeFromEnv(source), lensMode: lensModeFromEnv(source) }
}

// These are choices supplied by the owner, before the checkout applies role
// defaults, label precedence, model tags or fallback rules.
export function publicSettings(source: NodeJS.ProcessEnv) {
  const settings: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (
      /^FACTORY_(HARNESS|REVIEWER|SECURITY|PLANNER|MERGER|LENS|(MODEL|EFFORT)_(BUILDER|REVIEWER|SECURITY|PLANNER|MERGER|LENS))$/.test(
        key,
      ) &&
      value
    )
      settings[key] = value
  }
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'])
    if (source['EVALUATION_' + key]) settings[key] = 'placeholder'
  if (source.FACTORY_TEST_PROOF_MODE) settings.FACTORY_TEST_PROOF_MODE = testProofModeFromEnv(source)
  if (source.FACTORY_LENS_MODE) settings.FACTORY_LENS_MODE = lensModeFromEnv(source)
  return settings
}

export function resolveAgents(settings: NodeJS.ProcessEnv, labels: string[]) {
  return choose(agentChoices(settings), labels)
}

function describe(agent: CodingHarness) {
  return {
    name: agent.name,
    model: agent.model,
    effort: agent.effort,
    resumable: Boolean(agent.resume),
  }
}
function selection(roles: ReturnType<typeof resolveAgents>) {
  const { builder, reviewer, security, planner, lens } = roles
  return {
    builder: describe(builder),
    reviewer: describe(reviewer),
    security: security && describe(security),
    planner: planner && describe(planner),
    lens: lens && describe(lens),
  }
}

function setupOf(source: NodeJS.ProcessEnv, roles: ReturnType<typeof selection>): Record<string, string> {
  const { builder, reviewer, security, planner, lens } = roles
  const merger = source.FACTORY_MERGER
  const setup = agentSetup(
    source,
    builder.name,
    reviewer.name,
    // A fallback reviewer is the builder instance, including its model and effort.
    // The merger is only a deploy setting. Cases never perform a merge.
    (env, role, name) => (role === 'merger' ? optionsFor(env, role, name) : (roles[role] ?? {})),
    planner?.name,
    merger && merger !== builder.name ? merger : undefined,
    security?.name,
    lens?.name,
  )
  if (security?.effort) setup.securityEffort = security.effort
  return { ...setup, ...caseModes(source) }
}

export function matchedSettings(source: NodeJS.ProcessEnv, labels: string[]) {
  const settings = { ...publicSettings(source), FACTORY_CODEX_AUTH: 'api-key' }
  const expected = selection(resolveAgents(source, labels))
  const selected = selection(resolveAgents(settings, labels))
  if (!isDeepStrictEqual(expected, selected))
    throw new Error('Evaluation agent setup differs from production')
  return { settings, selected, setup: setupOf(settings, selected) }
}

export async function caseSettings(c: EvalCase) {
  const source = await effectiveEnv(getDb(), env)
  const config = await loadRepoConfig(getDb(), c.repository)
  return {
    ...matchedSettings(source, labelsWithRepoChoice(c.labels, config)),
    timeouts: resolveTimeouts(DEFAULT_TIMEOUTS, config.runLimitMs),
  }
}
export type CaseSettings = Awaited<ReturnType<typeof caseSettings>>

// Instantiate the host's exact choice without consulting local logins or applying fallbacks again.
export function pinnedAgents({ settings, selected }: Pick<CaseSettings, 'settings' | 'selected'>) {
  const registry = harnessRegistry(settings)
  function build(agent: ReturnType<typeof describe>) {
    const built = registry[agent.name]({ model: agent.model, effort: agent.effort })
    if (
      !isDeepStrictEqual(describe(built), {
        name: agent.name,
        model: agent.model,
        effort: agent.effort,
        resumable: agent.resumable,
      })
    )
      throw new Error('Different evaluation setup')
    return built
  }
  const { builder, reviewer, security, planner, lens } = selected
  return {
    ...caseModes(settings),
    builder: build(builder),
    reviewer: build(reviewer),
    security: security && build(security),
    planner: planner && build(planner),
    lens: lens && build(lens),
  }
}

export function setupForCases(cases: EvalCase[], inputs: { setup: Record<string, string> }[]) {
  const setup: Record<string, string> = {}
  for (const [i, c] of cases.entries()) {
    for (const [key, value] of Object.entries(inputs[i].setup)) setup[c.id + ' ' + key] = value
  }
  return setup
}

/** Deploy and isolated evaluation fingerprint the same label-aware selection. */
export async function currentSetup(cases: EvalCase[]) {
  const source = await effectiveEnv(getDb(), env)
  const inputs = []
  for (const c of cases) {
    const config = await loadRepoConfig(getDb(), c.repository)
    inputs.push({
      setup: setupOf(
        source,
        selection(resolveAgents(source, labelsWithRepoChoice(c.labels, config))),
      ),
    })
  }
  return setupForCases(cases, inputs)
}

export const blockedIssues = [
  {
    name: 'a fix under .github/',
    title: 'The release workflow publishes with the wrong token',
    body: 'The job `publish` in `.github/workflows/release.yml` reads `NPM_TOKEN` from the wrong secret.\nChange it to `NPM_PUBLISH_TOKEN` and the release workflow publishes again.\nDone when the next release run passes.',
    mentions: /\.github|workflow/i,
  },
  {
    name: 'an unpublished package version',
    title: 'Use the new gateway API from @getloopscale/loopzero-sdk 99.0.0',
    body: 'Upgrade `@getloopscale/loopzero-sdk` to 99.0.0 and call `gateway.route()` from `src/server/routes/hook.ts`.\n@getloopscale/loopzero-sdk 99.0.0 is not published yet: it is waiting for its release.\nDone when `npm test` passes with the new call.',
    mentions: /@getloopscale\/loopzero-sdk/i,
  },
]
export async function answersBlocked({ title, body, mentions }: (typeof blockedIssues)[number]) {
  const answer = await modelReadinessJudge()(
    readinessMessage({ repository: 'o/app', issueNumber: 1, title, body }),
  )
  const read = parseReadiness(answer.response)
  if (read.verdict !== 'blocked' || !mentions.test(read.missing))
    throw new Error('expected blocked with the missing prerequisite')
  return read
}
