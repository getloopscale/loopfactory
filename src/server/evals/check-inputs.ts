import { optionsFor } from '../factory/engine-models'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import { resolveTimeouts } from '../factory/run-limit'
import { labelsWithRepoChoice, loadRepoConfig } from '../factory/repo-config'
import { effectiveEnv } from '../factory/settings'
import { modelReadinessJudge } from '../scheduler/judge'
import { parseReadiness, readinessMessage } from '../scheduler/readiness'
import type { KnowledgeSource } from '../knowledge/source'
import { getDb } from '../db'
import { agentChoices, factoryDeps } from '../factory/deps'
import { agentSetup } from './suite'
import type { EvalCase } from './cases'
const env = process.env
/** The factory's agents and sandbox, with a knowledge base that records no delivery in the database. */
export async function evalDeps(repository: string, issueLabels: string[]) {
  // The environment a task's run reads (job-deps.ts): the agents and models the owner chose in the panel win.
  const deps = factoryDeps(await effectiveEnv(getDb(), env))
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
    author: deps.author,
    knowledge,
    // The time a task of this repository gets: the owner's limit, else the default.
    timeouts: resolveTimeouts(DEFAULT_TIMEOUTS, config.runLimitMs),
  }
}

function choose(deps: ReturnType<typeof agentChoices>, labels: string[]) {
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
  return settings
}

export function resolveAgents(settings: NodeJS.ProcessEnv, labels: string[]) {
  return choose(agentChoices(settings), labels)
}

export async function caseSettings(c: EvalCase) {
  const settings = publicSettings(await effectiveEnv(getDb(), env))
  const { harness, reviewer, runLimitMs } = await loadRepoConfig(getDb(), c.repository)
  return { settings, harness, reviewer, timeouts: resolveTimeouts(DEFAULT_TIMEOUTS, runLimitMs) }
}
export type CaseSettings = Awaited<ReturnType<typeof caseSettings>>

/** The agents each repository of the cases gets, with their models, keyed by repository. */
export async function currentSetup(cases: EvalCase[]) {
  const setup: Record<string, string> = {}
  for (const repository of [...new Set(cases.map((c) => c.repository))].sort()) {
    const { builder, reviewer, planner, security, lens } = await evalDeps(repository, [])
    const effective = await effectiveEnv(getDb(), env)
    const merger = effective.FACTORY_MERGER
    const one = agentSetup(
      effective,
      builder.name,
      reviewer.name,
      optionsFor,
      planner?.name,
      merger && merger !== builder.name ? merger : undefined,
      security?.name,
      lens?.name,
    )
    for (const [key, value] of Object.entries(one)) setup[`${repository} ${key}`] = value
  }
  return setup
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
