/**
 * The model behind each assistant of the panel, with the default written once. The agents, the setup page
 * and the catalog of agents all ask here, so what the page says is what the agent uses.
 */
/**
 * The factory's model on OpenRouter when nothing names another. Claude Haiku 5.5 was the cheapest model that passed
 * three tasks of the panel on 2026-12-24 (a closed JSON verdict, a tool call, an answer for the owner): 0.10 USD in
 * and 0.50 USD out per million tokens, against 3 and 15 for Claude Sonnet 4.6 and 0.40 and 1.60 for gpt-4.1-mini.
 */
export const DEFAULT_OPENROUTER_MODEL = 'openrouter/anthropic/claude-haiku-5.5'

export const chatModel = (env: NodeJS.ProcessEnv = process.env) =>
  env.FACTORY_CHAT_MODEL ?? DEFAULT_OPENROUTER_MODEL

export const chatCodexModel = (env: NodeJS.ProcessEnv = process.env) =>
  env.FACTORY_CHAT_CODEX_MODEL ?? 'openai-chatgpt/gpt-6.2-sol'

export const assistModel = (env: NodeJS.ProcessEnv = process.env) =>
  env.FACTORY_ASSIST_MODEL || DEFAULT_OPENROUTER_MODEL

/**
 * The model the coordinator drafts a scope decision with (`coordinator/draft.ts`). It is its own setting, not
 * the panel assistants': the drafter runs with nobody watching, so it must not change when a page's model
 * does.
 */
export const coordinatorModel = (env: NodeJS.ProcessEnv = process.env) =>
  env.FACTORY_COORDINATOR_MODEL || DEFAULT_OPENROUTER_MODEL
