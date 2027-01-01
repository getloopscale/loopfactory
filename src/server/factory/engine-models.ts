import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'

import type { AgentRole, EngineModels, ModelOption } from '../../shared/panel'

import { codexHomeOf } from './codex-auth'

/** What a coding agent is told besides the prompt: which model, and how hard to think. Both are optional. */
export type HarnessOptions = { model?: string; effort?: string }

/**
 * A model or an effort goes into a command line, so only a plain name is let through: letters, digits, dots,
 * dashes and underscores. The lists below are what the owner can pick; this is the last line of defence.
 */
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/
export const isSafeName = (value: string) => SAFE.test(value)
export function assertSafeName(value: string, what: string): string {
  if (!isSafeName(value)) throw new Error(`${what} "${value}" is not a plain name`)
  return value
}

/** The aliases the Claude Code CLI documents for `--model`, and the levels it takes for `--effort`. */
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE_MODELS: ModelOption[] = ['sonnet', 'opus', 'fable'].map((id) => ({
  id,
  label: id[0].toUpperCase() + id.slice(1),
  note: 'Apelido do Claude Code: sempre o modelo mais recente desta família.',
  efforts: CLAUDE_EFFORTS,
}))

export const FACTORY_MODELS = 'factory-models.json'

// Strip everything except the fields the panel and security reviewer use.
const entry = z.object({
  slug: z.string(),
  display_name: z.string().nullish(),
  description: z.string().nullish(),
  visibility: z.literal('list'),
  supported_reasoning_levels: z.array(z.object({ effort: z.string().optional() })).optional(),
})

// Discovery replaces the entire catalog. A partial list could hide the security model.
const discoveredEntry = entry.extend({
  slug: z.string().regex(SAFE),
  supported_reasoning_levels: z.array(z.object({ effort: z.string().regex(SAFE) })).min(1),
})
const visibility = z.object({ visibility: z.enum(['list', 'hide', 'none']) })
const catalog = z.object({ models: z.array(z.unknown()) })

export function discoveredModels(data: unknown) {
  return catalog
    .parse(data)
    .models.filter((value) => visibility.parse(value).visibility === 'list')
    .map((value) => discoveredEntry.parse(value))
}

function listedModels(data: unknown) {
  return catalog.parse(data).models.flatMap((value) => {
    const parsed = entry.safeParse(value)
    if (!parsed.success || !isSafeName(parsed.data.slug)) return []
    const model = parsed.data
    return [
      {
        ...model,
        supported_reasoning_levels: (model.supported_reasoning_levels ?? []).flatMap(
          ({ effort }) => (effort && isSafeName(effort) ? [{ effort }] : []),
        ),
      },
    ]
  })
}

// Match the harness when both credentials exist. An empty override is unset.
export const codexAuthPreference = (env: NodeJS.ProcessEnv) =>
  env.FACTORY_CODEX_AUTH || (env.OPENAI_API_KEY ? 'api-key' : undefined)

/** Subscription discovery never describes API-key access. Both modes retain the CLI fallbacks. */
export function codexModels(
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): ModelOption[] {
  const home = codexHomeOf(env)
  const discovery = join(home, FACTORY_MODELS)
  for (const path of [
    ...(codexAuthPreference(env) === 'api-key' ? [] : [discovery]),
    join(home, 'models_cache.json'),
    join(homedir(), '.codex', 'models_cache.json'),
  ]) {
    try {
      const parse = path === discovery ? discoveredModels : listedModels
      const models = parse(JSON.parse(read(path)))
      if (models.length)
        return models.map((m) => ({
          id: m.slug,
          label: m.display_name ?? m.slug,
          note: m.description ?? '',
          efforts: m.supported_reasoning_levels.map((l) => l.effort),
        }))
    } catch {
      // Missing or unreadable catalog. Try the next source.
    }
  }
  return []
}

/**
 * The model a Codex pass runs on when nobody chose one. The factory names it with `-m`, because the stream of
 * `codex exec` does not say which model it ran on, so provenance and cost would otherwise be unknown (#2042).
 */
export const CODEX_DEFAULT_MODEL = 'gpt-6.1-terra'

// Factory defaults for security reviews. The harness must verify the model and its
// supported effort against the current catalog before starting a pass.
const SECURITY_DEFAULTS: Record<string, string> = {
  'claude-code': 'sonnet',
  codex: CODEX_DEFAULT_MODEL,
}

/** The models and the effort levels of each agent the factory can run. */
export function engineModels(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): Record<string, EngineModels> {
  const codex = codexModels(env, read)
  return {
    'claude-code': {
      securityDefault: SECURITY_DEFAULTS['claude-code'],
      models: CLAUDE_MODELS,
      efforts: CLAUDE_EFFORTS,
    },
    codex: {
      securityDefault: SECURITY_DEFAULTS.codex,
      models: codex,
      efforts: [...new Set(codex.flatMap((m) => m.efforts))],
    },
  }
}

/** The names of the settings that carry a role's model and effort, which an environment can also set. */
export const MODEL_ENV: Record<AgentRole, string> = {
  builder: 'FACTORY_MODEL_BUILDER',
  planner: 'FACTORY_MODEL_PLANNER',
  reviewer: 'FACTORY_MODEL_REVIEWER',
  merger: 'FACTORY_MODEL_MERGER',
  security: 'FACTORY_MODEL_SECURITY',
  lens: 'FACTORY_MODEL_LENS',
}
export const EFFORT_ENV: Record<AgentRole, string> = {
  builder: 'FACTORY_EFFORT_BUILDER',
  planner: 'FACTORY_EFFORT_PLANNER',
  reviewer: 'FACTORY_EFFORT_REVIEWER',
  merger: 'FACTORY_EFFORT_MERGER',
  /** Never read: the security role's effort is pinned (`securityEffort`). */
  security: 'FACTORY_EFFORT_SECURITY',
  lens: 'FACTORY_EFFORT_LENS',
}

/**
 * A model or effort is kept with the agent it was chosen for ("codex:gpt-6.1-sol"), so a choice made for one
 * agent is never handed to the other when the agent changes, or when an issue's label names the other.
 */
export const tagged = (engine: string, value: string) => `${engine}:${value}`

export function untag(value: string | undefined, engine: string): string | undefined {
  if (!value) return undefined
  const at = value.indexOf(':')
  return at > 0 && value.slice(0, at) === engine && value.length > at + 1
    ? value.slice(at + 1)
    : undefined
}

// Without a matching override Run.open reuses the reviewer's entire harness.
export function lensHasOwnHarness(env: NodeJS.ProcessEnv, engine: string): boolean {
  return (
    Boolean(env.FACTORY_LENS) ||
    untag(env.FACTORY_MODEL_LENS, engine) !== undefined ||
    untag(env.FACTORY_EFFORT_LENS, engine) !== undefined
  )
}

/**
 * What a role tells the agent it ends up running. The planner and the reviewer use the builder's model and
 * effort until given their own, as they use its agent, but only when it is the same agent. The lens follows the
 * reviewer first, then the builder (#701).
 */
export function optionsFor(
  env: NodeJS.ProcessEnv,
  role: AgentRole,
  engine: string,
): HarnessOptions {
  if (role === 'security') {
    const model = [
      untag(env[MODEL_ENV.security], engine),
      untag(env[MODEL_ENV.reviewer], engine),
      SECURITY_DEFAULTS[engine],
    ].find((value) => value && isSafeName(value))
    return model ? { model } : {}
  }
  const pick = (names: Record<AgentRole, string>) =>
    untag(env[names[role]], engine) ??
    (role === 'lens' ? untag(env[names.reviewer], engine) : undefined) ??
    (role === 'builder' ? undefined : untag(env[names.builder], engine))
  const model = pick(MODEL_ENV)
  const effort = pick(EFFORT_ENV)
  return {
    ...(model && isSafeName(model) ? { model } : {}),
    ...(effort && isSafeName(effort) ? { effort } : {}),
  }
}

export { securityEffort } from '../../shared/panel'
