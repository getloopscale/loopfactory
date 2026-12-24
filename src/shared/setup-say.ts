/** Only values already shown in the report belong here. Never include credentials. */
type SetupValues = {
  count?: number
  status?: number
  owner?: string
  events?: string
  provider?: string
  variable?: string
  said?: string
  balance?: string
  minutes?: number
  reason?: string
  repository?: string
  error?: string
  first?: string
  more?: number
  sha?: string
  branch?: string | null
  syncedAt?: string | null
  written?: number
  pending?: number
}

export const SETUP_ACTIONS_EN = {
  choose: 'Choose which repositories it reaches',
  install: 'Install it and choose repositories',
  settings: 'Open the App settings',
  keys: 'Manage the keys',
  credit: 'Add credit',
  enable: 'Enable one',
}

export const SETUP_CLI_EN = (mode: 'configured' | 'default') =>
  ' The Claude Code CLI needed to change accounts is missing or cannot run. Run pnpm claude:install on the host as the service user.' +
  (mode === 'configured' ? ' Correct or unset FACTORY_CLAUDE_BIN.' : '')

type Sentence = (v: SetupValues) => string

/** The API keeps its English detail for clients that do not render the message code. */
export const SETUP_SAY_EN = {
  diagnostic: (v) => v.error ?? '',
  knowledgeNone: () =>
    'Optional. No knowledge repository is chosen, so the agents work from the code and the issue alone.',
  syncFailed: (v) => `${v.repository}: the last sync failed: ${v.error}`,
  syncWaiting: (v) => `${v.repository}: waiting for the first sync.`,
  okf: (v) =>
    `${v.repository}: the agents read it, but it is not an OKF bundle in everything: ${v.first}${v.more ? ` (and ${v.more} more)` : ''}.`,
  synced: (v) =>
    `${v.repository} at ${v.sha} (${v.branch}), synced ${v.syncedAt}. ${v.written} note(s) written, ${v.pending} waiting.`,
  providerUnknown: (v) =>
    `FACTORY_ASSIST_MODEL names a provider this page does not know ("${v.provider}"), so it cannot say whether the key is set.`,
  assistantOn: () => 'The helper under each text box is on.',
  assistantMissing: (v) =>
    `The helper under each text box needs ${v.variable} on the server. Everything else works without it, but you would have to write the requests yourself.`,
  dockerDown: (v) =>
    `FACTORY_SANDBOX is docker, but the Docker daemon does not answer${v.reason ? ` (${v.reason})` : ''}. No agent runs without a sandbox: start Docker, and let the factory's service user reach it.`,
  e2b: (v) => `E2B sandboxes, ${v.minutes} minutes each at most.`,
  e2bMissing: () =>
    'FACTORY_SANDBOX is e2b, but E2B_API_KEY is not set. No agent runs without a sandbox.',
  vercel: () => 'Vercel Sandbox credentials are set.',
  vercelMissing: () =>
    'VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID are not all set. No agent runs without a sandbox.',
  events: () => 'The App subscribes to every event the factory reads.',
  eventsMissing: (v) =>
    `The App does not subscribe to ${v.events}, so GitHub never tells the factory about them. Turn them on under "Subscribe to events".`,
  chatMissing: () =>
    'OPENROUTER_API_KEY is not set. The chat and the guides can still use your ChatGPT subscription: choose it in the model picker.',
  noCredit: () =>
    'The OpenRouter key has no credit left, so the chat and the guides cannot answer. Add credit, or choose ChatGPT in the model picker.',
  githubMissing: () =>
    'GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH are not set. Register a GitHub App for this account and set both in .env.local.',
  reach: (v) => `It reaches ${v.count} repositor${v.count === 1 ? 'y' : 'ies'}.`,
  install: (v) =>
    `The App is not installed on any repository yet. It is private, so only ${v.owner ?? 'its owner'} can install it: sign in to GitHub as that account first.`,
  noDelivery: () => 'GitHub has not delivered anything yet.',
  accepted: () => 'The last delivery was accepted.',
  deliveryFailed: (v) => `The last delivery got ${v.status}. Is the tunnel up?`,
  secret: () => 'Set.',
  secretMissing: () => 'GITHUB_WEBHOOK_SECRET is not set, so every delivery is refused.',
  enabled: (v) => `${v.count} enabled.`,
  noneEnabled: () => 'No repository is enabled, so a labelled issue does nothing.',
  subscription: () => 'Paid by your subscription.',
  apiKey: () => 'Paid by an API key.',
  refused: (v) =>
    `OpenRouter refuses ${v.variable} (HTTP ${v.status}${v.said ? `: ${v.said}` : ''}). Every assistant on it fails until the key is replaced.`,
  docker: (v) =>
    v.count === undefined
      ? 'Docker sandboxes on this machine.'
      : `Docker sandboxes on this machine (${v.count} running now).`,
  credit: (v) =>
    v.balance === undefined
      ? 'The OpenRouter key is set.'
      : `The OpenRouter key has $${v.balance} left.`,
} satisfies Record<string, Sentence>

export type SetupSay = { code: keyof typeof SETUP_SAY_EN; values: SetupValues }
export type SetupSentences = Record<SetupSay['code'], Sentence>
