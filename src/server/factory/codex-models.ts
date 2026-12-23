import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteJson } from 'loopzero-sdk/persistence'

import type { FetchLike } from '../github/app'
import type { CodexLogin } from './codex-auth'
import { FACTORY_MODELS, discoveredModels } from './engine-models'

const FRESH_MS = 15 * 60_000

/** Use the subscription CLI's model list. A failed refresh must never break a pass or erase a good list. */
export async function refreshCodexModels(
  home: string,
  version: string,
  login: () => Promise<CodexLogin>,
  request: FetchLike = fetch,
): Promise<void> {
  const path = join(home, FACTORY_MODELS)
  try {
    const cached = await stat(path)
    if (
      Date.now() - cached.mtimeMs < FRESH_MS &&
      discoveredModels(JSON.parse(await readFile(path, 'utf8'))).length > 0
    )
      return
  } catch {
    // A missing or malformed file needs discovery even if it was just written.
  }
  try {
    const { accessToken, accountId } = await login()
    const response = await request(
      `https://chatgpt.com/backend-api/codex/models?client_version=${version}`,
      {
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
          version,
          originator: 'codex_cli_rs',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      },
    )
    if (!response.ok) return
    const models = discoveredModels(await response.json())
    if (models.length > 0) {
      await atomicWriteJson(path, { models })
    }
  } catch {
    // Keep the last catalog and the CLI fallbacks. Never log credentials or response bodies.
  }
}
