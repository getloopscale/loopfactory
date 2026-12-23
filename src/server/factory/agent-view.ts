import type { AgentsView } from '../../shared/panel'
import type { Database } from '../db'

import { agentCatalog } from './agent-catalog'
import { agentSettingsSnapshot } from './settings'

/** The agents as they work now, and what can be changed about them: the catalog read with the owner's choices laid over. */
export async function agentsView(
  db: Database,
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): Promise<AgentsView> {
  const { resolved, settings } = await agentSettingsSnapshot(db, env)
  return { ...agentCatalog(resolved, read), settings }
}
