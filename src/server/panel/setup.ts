import { SETUP_CLI_EN, SETUP_ACTIONS_EN, SETUP_SAY_EN, type SetupSay } from '../../shared/setup-say'
import type { AppEvents, AppHooks, AppRepos } from '../github/app'
import type { KnowledgeStatus } from '../../shared/knowledge'
import type { SetupItem, SetupReport, KeyProvider, ProviderAccount } from '../../shared/panel'

import { claudeAvailable } from '../factory/claude-login'
import { claudeCredentialFromEnv } from '../factory/harness-claude'
import { codexCredentialFromEnv } from '../factory/harness-codex'
import { KEY_VARIABLE } from '../factory/provider-keys'
import { assistModel } from '../factory/models'
import { e2bMaxSessionMs } from '../factory/e2b-sandbox'
import { missingRoutedEvents } from '../ingest/decide'
import { vercelCredentials } from '../factory/vercel-sandbox'

/** Questions the report cannot answer from the environment: they ask the machine or another service. */
export type Probes = {
  /**
   * The Docker sandboxes running now, or why the daemon does not answer (`down`: a sentence of the factory's
   * own, shown as it is, never what docker printed), or nothing when it does not answer and the reason is unknown.
   */
  docker?: () => Promise<{ running: number } | { down: string } | undefined>
  /** What an OpenRouter key can still spend, in dollars; nothing when it could not be asked. */
  openrouterCredit?: (key: string) => Promise<number | undefined>
  /** Whether OpenRouter takes the key; nothing when it could not be asked. */
  openrouterKey?: (key: string) => Promise<KeyCheck | undefined>
}

/** A provider's answer about a key: it takes it, or refuses it with the HTTP status and what it said. */
export type KeyCheck = { state: 'accepted' } | { state: 'refused'; status: number; said?: string }

function say(code: SetupSay['code'], values: SetupSay['values'] = {}) {
  return { say: { code, values }, detail: SETUP_SAY_EN[code](values) }
}

function link(action: keyof typeof SETUP_ACTIONS_EN, href: string) {
  return { action, label: SETUP_ACTIONS_EN[action], href }
}

const KEYS_PAGE = link('keys', 'https://openrouter.ai/settings/keys')

export type SetupInput = {
  accounts?: Partial<Record<KeyProvider, ProviderAccount>>
  env: NodeJS.ProcessEnv
  probes?: Probes
  /** The App, when its credentials are there to build it. */
  github: (AppHooks & AppRepos & AppEvents) | undefined
  enabledRepositories: number
  /** The knowledge base, when the database could say. */
  knowledge?: KnowledgeStatus
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

function assistantProvider(
  env: NodeJS.ProcessEnv,
): 'openrouter' | 'anthropic' | 'openai' | undefined {
  const name = assistModel(env).split('/')[0]
  return name === 'anthropic' || name === 'openrouter' || name === 'openai' ? name : undefined
}

/**
 * The knowledge base every agent reads. It is optional, so it never stops the factory from being ready: a
 * line that needs a look says what to do, and the form under the line does it.
 */
export function knowledgeItem(status: KnowledgeStatus): SetupItem {
  const base = { id: 'knowledge', label: 'Knowledge base' }
  if (!status.repository) {
    return {
      ...base,
      status: 'warn',
      ...say('knowledgeNone'),
    }
  }
  if (status.error) {
    return {
      ...base,
      status: 'warn',
      ...say('syncFailed', { repository: status.repository, error: status.error }),
    }
  }
  if (!status.knowledgeSha) {
    return { ...base, status: 'warn', ...say('syncWaiting', { repository: status.repository }) }
  }
  if (status.okfProblems.length > 0) {
    const [first] = status.okfProblems
    const more = status.okfProblems.length - 1
    return {
      ...base,
      status: 'warn',
      ...say('okf', { repository: status.repository, first, more }),
    }
  }
  return {
    ...base,
    status: 'ok',
    ...say('synced', {
      repository: status.repository,
      sha: status.knowledgeSha.slice(0, 7),
      branch: status.readBranch,
      syncedAt: status.syncedAt,
      written: status.writtenNotes,
      pending: status.pendingNotes,
    }),
  }
}

/** The helper under every text box calls a model with the factory's own key, which a subscription cannot be. */
export function assistantItem(env: NodeJS.ProcessEnv, openrouter?: KeyCheck): SetupItem {
  const provider = assistantProvider(env)
  if (!provider) {
    return {
      id: 'assistant',
      label: 'Writing assistant',
      status: 'warn',
      ...say('providerUnknown', { provider: assistModel(env).split('/')[0] }),
    }
  }
  const key = KEY_VARIABLE[provider]
  if (env[key] && provider === 'openrouter' && openrouter?.state === 'refused') {
    return {
      id: 'assistant',
      label: 'Writing assistant',
      status: 'warn',
      ...say('refused', { variable: key, status: openrouter.status, said: openrouter.said }),
      link: KEYS_PAGE,
    }
  }
  return env[key]
    ? {
        id: 'assistant',
        label: 'Writing assistant',
        status: 'ok',
        ...say('assistantOn'),
      }
    : {
        id: 'assistant',
        label: 'Writing assistant',
        status: 'warn',
        ...say('assistantMissing', { variable: key }),
      }
}

function agentItems(env: NodeJS.ProcessEnv): SetupItem[] {
  const items: SetupItem[] = []
  try {
    const { kind } = claudeCredentialFromEnv(env)
    items.push({
      id: 'claude',
      label: 'Claude Code',
      status: 'ok',
      ...say(kind === 'subscription' ? 'subscription' : 'apiKey'),
    })
  } catch (error) {
    items.push({
      id: 'claude',
      label: 'Claude Code',
      status: 'warn',
      ...say('diagnostic', { error: message(error) }),
    })
  }
  try {
    const { kind } = codexCredentialFromEnv(env)
    items.push({
      id: 'codex',
      label: 'Codex',
      status: 'ok',
      ...say(kind === 'subscription' ? 'subscription' : 'apiKey'),
    })
  } catch (error) {
    items.push({
      id: 'codex',
      label: 'Codex',
      status: 'warn',
      ...say('diagnostic', { error: message(error) }),
    })
  }
  return items
}

/**
 * Where agents run, as it is configured: on this machine in Docker, or on Vercel. Only the one in use is
 * judged, because the credentials of the other say nothing about whether a run can start.
 */
export async function sandboxItem(env: NodeJS.ProcessEnv, probes: Probes): Promise<SetupItem> {
  if (env.FACTORY_SANDBOX === 'docker') {
    const docker = await probes.docker?.()
    if (probes.docker && (!docker || 'down' in docker)) {
      const reason = docker?.down
      return {
        id: 'sandbox',
        label: 'Sandbox',
        status: 'missing',
        ...say('dockerDown', { reason }),
      }
    }
    return {
      id: 'sandbox',
      label: 'Sandbox',
      status: 'ok',
      ...say('docker', { count: docker && 'running' in docker ? docker.running : undefined }),
    }
  }
  if (env.FACTORY_SANDBOX?.trim() === 'e2b') {
    return env.E2B_API_KEY
      ? {
          id: 'sandbox',
          label: 'Sandbox',
          status: 'ok',
          ...say('e2b', { minutes: Math.round(e2bMaxSessionMs(env) / 60_000) }),
        }
      : {
          id: 'sandbox',
          label: 'Sandbox',
          status: 'missing',
          ...say('e2bMissing'),
        }
  }
  return vercelCredentials(env)
    ? {
        id: 'sandbox',
        label: 'Sandbox',
        status: 'ok',
        ...say('vercel'),
      }
    : {
        id: 'sandbox',
        label: 'Sandbox',
        status: 'missing',
        ...say('vercelMissing'),
      }
}

/**
 * The events the App is subscribed to, against the ones the factory reads. An event that is not
 * subscribed is never delivered, and nothing else says so: the webhook just stays quiet about it.
 */
export async function eventsItem(github: AppEvents): Promise<SetupItem> {
  const base = { id: 'events', label: 'Webhook events' }
  try {
    const { events, settingsUrl } = await github.subscriptions()
    const missing = missingRoutedEvents(events)
    if (missing.length === 0) {
      return {
        ...base,
        status: 'ok',
        ...say('events'),
      }
    }
    return {
      ...base,
      status: 'warn',
      ...say('eventsMissing', { events: missing.join(', ') }),
      link: link('settings', settingsUrl),
    }
  } catch (error) {
    return { ...base, status: 'warn', ...say('diagnostic', { error: message(error) }) }
  }
}

const CREDITS_PAGE = link('credit', 'https://openrouter.ai/settings/credits')

/**
 * The assistant of the chat and the page guides. It runs on OpenRouter or on the owner's ChatGPT, so it
 * never blocks the factory, but a key with no credit left is the kind of thing that is found out by a chat
 * that does not answer, and this is where to see it first.
 */
export async function chatItem(
  env: NodeJS.ProcessEnv,
  probes: Probes,
  check?: KeyCheck,
): Promise<SetupItem> {
  const key = env.OPENROUTER_API_KEY
  if (!key) {
    return {
      id: 'chat',
      label: 'Chat and guides',
      status: 'warn',
      ...say('chatMissing'),
    }
  }
  if (check?.state === 'refused') {
    return {
      id: 'chat',
      label: 'Chat and guides',
      status: 'warn',
      ...say('refused', { variable: 'OPENROUTER_API_KEY', status: check.status, said: check.said }),
      link: KEYS_PAGE,
    }
  }
  const left = await probes.openrouterCredit?.(key)
  if (left !== undefined && left < 0.05) {
    return {
      id: 'chat',
      label: 'Chat and guides',
      status: 'warn',
      ...say('noCredit'),
      link: CREDITS_PAGE,
    }
  }
  return {
    id: 'chat',
    label: 'Chat and guides',
    status: 'ok',
    ...say('credit', { balance: left?.toFixed(2) }),
  }
}

/**
 * What stands between a fresh install and a first pull request, one line each, with the page that fixes
 * it where there is one. It reads configuration and asks GitHub; it never prints a secret, only whether
 * one is there and what pays for it.
 */
export async function setupReport({
  accounts,
  env,
  github,
  enabledRepositories,
  probes = {},
  knowledge,
}: SetupInput): Promise<SetupReport> {
  const items: SetupItem[] = []
  const slug = env.GITHUB_APP_SLUG
  const install = slug ? `https://github.com/apps/${slug}/installations/new` : undefined

  if (!github) {
    items.push({
      id: 'github',
      label: 'GitHub App',
      status: 'missing',
      ...say('githubMissing'),
    })
  } else {
    try {
      const reached = await github.installationRepositories()
      const where = await github.installations().catch(() => [])
      const owner = await github.owner().catch(() => undefined)
      items.push(
        reached.length > 0
          ? {
              id: 'github',
              label: 'GitHub App',
              status: 'ok',
              ...say('reach', { count: reached.length }),
              // The page of the account it is installed on, which a private App's owner can always open.
              ...(where[0] || install
                ? {
                    link: link('choose', where[0]?.url ?? install!),
                  }
                : {}),
            }
          : {
              id: 'github',
              label: 'GitHub App',
              status: 'missing',
              ...say('install', { owner }),
              ...(install ? { link: link('install', install) } : {}),
            },
      )
    } catch (error) {
      items.push({
        id: 'github',
        label: 'GitHub App',
        status: 'missing',
        ...say('diagnostic', { error: message(error) }),
      })
    }

    try {
      const [latest] = await github.hookDeliveries({ pages: 1 })
      items.push(
        !latest
          ? {
              id: 'webhook',
              label: 'Webhook',
              status: 'warn',
              ...say('noDelivery'),
            }
          : latest.statusCode >= 200 && latest.statusCode < 300
            ? {
                id: 'webhook',
                label: 'Webhook',
                status: 'ok',
                ...say('accepted'),
              }
            : {
                id: 'webhook',
                label: 'Webhook',
                status: 'warn',
                ...say('deliveryFailed', { status: latest.statusCode }),
              },
      )
    } catch (error) {
      items.push({
        id: 'webhook',
        label: 'Webhook',
        status: 'warn',
        ...say('diagnostic', { error: message(error) }),
      })
    }
    items.push(await eventsItem(github))
  }

  items.push(
    env.GITHUB_WEBHOOK_SECRET
      ? { id: 'secret', label: 'Webhook secret', status: 'ok', ...say('secret') }
      : {
          id: 'secret',
          label: 'Webhook secret',
          status: 'missing',
          ...say('secretMissing'),
        },
  )
  items.push(await sandboxItem(env, probes))
  const agents = agentItems(env)
  // One working agent is enough to start: the other is a choice, not a blocker.
  if (!agents.some((a) => a.status === 'ok')) {
    for (const a of agents) a.status = 'missing'
  }
  // Only switching accounts needs the host CLI. Sandbox runs install their own copy.
  const claude = agents.find((agent) => agent.id === 'claude')
  if (claude && !claudeAvailable(env)) {
    if (claude.status === 'ok') claude.status = 'warn'
    claude.cliMissing = env.FACTORY_CLAUDE_BIN ? 'configured' : 'default'
    claude.detail += SETUP_CLI_EN(claude.cliMissing)
  }
  items.push(...agents)
  // Asked once: the chat, the guides and, on OpenRouter, the writing assistant hold the same key.
  const openrouter = env.OPENROUTER_API_KEY
    ? await probes.openrouterKey?.(env.OPENROUTER_API_KEY)
    : undefined
  items.push(assistantItem(env, openrouter))
  items.push(await chatItem(env, probes, openrouter))
  items.push(
    enabledRepositories > 0
      ? {
          id: 'repositories',
          label: 'Repositories',
          status: 'ok',
          ...say('enabled', { count: enabledRepositories }),
        }
      : {
          id: 'repositories',
          label: 'Repositories',
          status: 'missing',
          ...say('noneEnabled'),
          link: link('enable', '/repositories'),
        },
  )
  if (knowledge) items.push(knowledgeItem(knowledge))
  if (accounts) {
    const sandbox = env.FACTORY_SANDBOX?.trim() || 'vercel'
    const providers: Record<string, KeyProvider | undefined> = {
      sandbox: sandbox === 'e2b' || sandbox === 'vercel' ? sandbox : undefined,
      claude: 'anthropic',
      codex: 'openai',
      chat: 'openrouter',
      assistant: assistantProvider(env),
    }
    for (const item of items) {
      const provider = providers[item.id]
      if (provider) item.account = accounts[provider]
    }
  }
  return { ready: items.every((i) => i.status !== 'missing'), items }
}
