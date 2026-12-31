import { readFileSync } from 'node:fs'

import { knowledgeRoot, knowledgeSource } from '../knowledge/source'
import { readRecipe } from './recipe'
import { getDb } from '../db'
import { createGithubApp } from '../github/app'
import { listOpenIssues } from '../github/issues'
import { botAuthor } from '../github/bot-author'

import type { ReleaseMode } from './deliver'
import type { CodingHarness } from './harness'
import { engineModels, lensHasOwnHarness, optionsFor } from './engine-models'
import { freshCodexLogin } from './codex-auth'
import { refreshCodexModels } from './codex-models'
import { CODEX_VERSION, codexCredentialFromEnv } from './harness-codex'
import { securityEfforts, securityOptions } from './security-role'
import {
  automaticReviewers,
  canStart,
  DEFAULT_HARNESS,
  harnessRegistry,
  type HarnessRegistry,
  pickHarness,
  plannerFor,
  plannerIsDefault,
  reviewerFor,
} from './harness-registry'
import { ownRepository } from '../evals/cases'
import type { RunTaskDeps } from './run-task'
import { sandboxProviderFromEnv } from './sandbox-provider'

const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

/**
 * What a run needs, from the environment. It is read when a job starts, not at boot, so the
 * server can come up (and answer liveness and readiness) before every credential is in place.
 */
/** `manual` unless the environment says otherwise, and an unknown word is an error, not a default. */
export function releaseModeFromEnv(env: NodeJS.ProcessEnv): ReleaseMode {
  const mode = env.FACTORY_RELEASE_MODE || 'manual'
  if (mode !== 'manual' && mode !== 'trial' && mode !== 'auto') {
    throw new Error(`FACTORY_RELEASE_MODE must be manual, trial or auto, got ${mode}`)
  }
  return mode
}

const apps = new Map<string, ReturnType<typeof createGithubApp>>()

/**
 * The App, signed with its own key. One per credential, so what it remembers (a token for a
 * repository, the list of repositories it reaches) is shared by everything that asks.
 */
export function githubAppFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const appId = required(env, 'GITHUB_APP_ID')
  const keyPath = required(env, 'GITHUB_APP_PRIVATE_KEY_PATH')
  const known = apps.get(`${appId}:${keyPath}`)
  if (known) return known
  const created = createGithubApp({ appId, privateKey: readFileSync(keyPath, 'utf8') })
  apps.set(`${appId}:${keyPath}`, created)
  return created
}

/**
 * The agent that runs the lenses (#701), given the reviewer's agent for the task: `FACTORY_LENS` when it names one, the
 * reviewer's agent built again when a model or an effort was chosen for the lens on it, and nothing otherwise, so the
 * reviewer runs them. An unknown agent is refused, as for every role.
 */
export function lensFor(
  registry: HarnessRegistry,
  env: NodeJS.ProcessEnv,
  reviewer: string,
): CodingHarness | undefined {
  const name = env.FACTORY_LENS || reviewer
  if (!lensHasOwnHarness(env, name)) return undefined
  const build = registry[name]
  if (!build)
    throw new Error(`unknown agent "${name}" (known: ${Object.keys(registry).join(', ')})`)
  return build(optionsFor(env, 'lens', name))
}

/** Selection precedes sandbox preparation, so security can be the first use of Codex on this host. */
export async function securityFor(registry: HarnessRegistry, env: NodeJS.ProcessEnv) {
  const name = env.FACTORY_SECURITY || env.FACTORY_HARNESS || DEFAULT_HARNESS
  const build = registry[name]
  if (!build) return undefined
  if (name === 'codex') {
    try {
      const credential = codexCredentialFromEnv(env)
      if (credential.kind === 'subscription') {
        await refreshCodexModels(credential.home, CODEX_VERSION, () => freshCodexLogin({ env }))
      }
    } catch {
      // No usable Codex credential. A required review must still fail closed.
      return undefined
    }
  }
  const catalog = engineModels(env)[name]
  const { model } = optionsFor(env, 'security', name)
  const options = securityOptions(securityEfforts(catalog, model), { model })
  return options ? build(options) : undefined
}

export function factoryDeps(env: NodeJS.ProcessEnv = process.env): RunTaskDeps {
  const author = botAuthor(env)
  const registry = harnessRegistry(env)
  const fallback = env.FACTORY_HARNESS || DEFAULT_HARNESS
  const pick = (labels: string[]) =>
    pickHarness(registry, fallback, labels, 'harness', (engine) =>
      optionsFor(env, 'builder', engine),
    )
  // The reviewer is another agent than the builder when one can start (#1179): the same agent in a fresh session
  // shares the builder's blind spots. FACTORY_REVIEWER or a `reviewer:<name>` label can name any agent.
  const reviewerChoice = (labels: string[], builder: string) => ({
    configured: env.FACTORY_REVIEWER,
    builder,
    labels,
    ready: (name: string) => canStart(registry, name),
    optionsFor: (engine: string) => optionsFor(env, 'reviewer', engine),
  })
  const mergerName = env.FACTORY_MERGER
  const pickMerger = (labels: string[]) =>
    mergerName || labels.some((l) => /^merger:/i.test(l))
      ? pickHarness(registry, mergerName ?? fallback, labels, 'merger', (engine) =>
          optionsFor(env, 'merger', engine),
        )
      : undefined
  const pickPlanner = (labels: string[], builder: string) =>
    plannerFor(registry, {
      configured: env.FACTORY_PLANNER,
      builder,
      labels,
      ready: (name) => canStart(registry, name),
      optionsFor: (engine) => optionsFor(env, 'planner', engine),
    })
  return {
    db: getDb(),
    github: githubAppFromEnv(env),
    sandbox: sandboxProviderFromEnv(env),
    harness: pick,
    releaseMode: releaseModeFromEnv(env),
    ownRepository: ownRepository(env),
    evaluationMode:
      env.FACTORY_EVALUATION_MODE === 'off' || env.FACTORY_EVALUATION_MODE === 'auto'
        ? env.FACTORY_EVALUATION_MODE
        : 'trial',
    reviewer: (labels, builder) => reviewerFor(registry, reviewerChoice(labels, builder)),
    automaticReviewers: (labels, builder) =>
      automaticReviewers(registry, reviewerChoice(labels, builder)),
    merger: pickMerger,
    lens: (reviewer) => lensFor(registry, env, reviewer),
    security: () => securityFor(registry, env),
    listOpenIssues: (repo, token) => listOpenIssues(repo, null, token),
    planner: pickPlanner,
    automaticPlanner: (labels) => plannerIsDefault(env.FACTORY_PLANNER, labels),
    author,
    knowledge: knowledgeSource(getDb(), knowledgeRoot(env)),
    fetchRecipe: (repo, token) => readRecipe(repo, token),
  }
}
