import { eq } from 'drizzle-orm'

import { KEY_PROVIDERS, type SetupReport } from '../../shared/panel'
import { getDb } from '../db'
import { repository } from '../db/schema'
import { withClaudeToken } from '../factory/claude-token'
import { githubAppFromEnv } from '../factory/deps'
import { accountInfo, withProviderKeys } from '../factory/provider-keys'
import { knowledgeStatus } from '../knowledge/sync'

import { buildProgress } from './provider-account'
import { setupReport } from './setup'
import { realProbes } from './setup-probes'

/** What stands between this install and a first pull request, read from the environment and from GitHub. */
export async function readSetup(env: NodeJS.ProcessEnv = process.env): Promise<SetupReport> {
  let github
  try {
    github = githubAppFromEnv(env)
  } catch {
    // Without the App's credentials the report says so as its first line.
  }
  const enabled = await getDb()
    .select({ id: repository.id })
    .from(repository)
    .where(eq(repository.enabled, true))
  const accounts = Object.fromEntries(
    KEY_PROVIDERS.map((provider) => [provider, accountInfo(provider, env)]),
  )
  accounts.e2b.progress = await buildProgress(getDb())
  return setupReport({
    accounts,
    env: withProviderKeys(withClaudeToken(env)),
    github,
    enabledRepositories: enabled.length,
    knowledge: await knowledgeStatus(getDb()),
    probes: realProbes,
  })
}
