import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { KEY_PROVIDERS, type KeyProvider, type ProviderAccount } from '../../shared/panel'
import { hasCodexLogin } from './codex-auth'

export const KEY_VARIABLE = {
  e2b: 'E2B_API_KEY',
  vercel: 'VERCEL_TOKEN',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
} as const

type Stored = { key: string; setAt: string; id: string }
const directory = (env: NodeJS.ProcessEnv) =>
  resolve(env.FACTORY_PROVIDER_KEYS_DIR || '.secrets/provider-keys')

/** Only a missing file means the environment is still authoritative. */
export function storedKey(provider: KeyProvider, env = process.env): Stored | undefined {
  try {
    const value = JSON.parse(readFileSync(resolve(directory(env), provider), 'utf8')) as Stored
    if (!value.key || typeof value.key !== 'string')
      throw new Error('Invalid provider credential file')
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

// A run can wait for a slot or renew a sandbox. Capture the generation at the
// actual credential read, separately for each concurrent run, conversation or turn.
type SandboxAccount = { provider: 'e2b' | 'vercel'; id?: string; dir: string }
const operation = new AsyncLocalStorage<{ account?: SandboxAccount }>()

export function withSandboxAccount<T>(work: () => T): T {
  return operation.run({}, work)
}

export const sandboxGeneration = () => operation.getStore()?.account?.id

export function sandboxAccountCurrent(): boolean {
  const account = operation.getStore()?.account
  return (
    !account ||
    storedKey(account.provider, { FACTORY_PROVIDER_KEYS_DIR: account.dir })?.id === account.id
  )
}

export function sandboxKey(provider: SandboxAccount['provider'], env = process.env) {
  const active = storedKey(provider, env)
  const run = operation.getStore()
  if (run) run.account = { provider, id: active?.id, dir: directory(env) }
  return active?.key ?? env[KEY_VARIABLE[provider]]
}

export function providerKey(provider: KeyProvider, env = process.env) {
  return storedKey(provider, env)?.key ?? env[KEY_VARIABLE[provider]]
}

// Codex defaults to API billing when it sees an OpenAI key. Preserve a connected
// subscription before exposing a first assistant key to the SDK or a worker.
export function applyProviderKey(env: NodeJS.ProcessEnv, provider: KeyProvider, key: string) {
  if (provider === 'openai' && !env.FACTORY_CODEX_AUTH && !env.OPENAI_API_KEY && hasCodexLogin(env))
    env.FACTORY_CODEX_AUTH = 'subscription'
  env[KEY_VARIABLE[provider]] = key
}

export function withProviderKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...env }
  for (const provider of KEY_PROVIDERS) {
    const active = storedKey(provider, env)
    if (active) applyProviderKey(result, provider, active.key)
  }
  return result
}

export function accountInfo(provider: KeyProvider, env = process.env): ProviderAccount {
  const active = storedKey(provider, env)
  const key = active?.key ?? env[KEY_VARIABLE[provider]]
  return {
    provider,
    ...(key && key.length > 4 ? { lastFour: key.slice(-4) } : {}),
    setAt: active?.setAt,
  }
}

/** Same-directory rename keeps readers on the previous complete value until activation. */
export function saveKey(
  provider: KeyProvider,
  key: string,
  env = process.env,
  id: string = randomUUID(),
) {
  const dir = directory(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = resolve(dir, randomUUID())
  try {
    writeFileSync(tmp, JSON.stringify({ key, id, setAt: new Date().toISOString() }), {
      mode: 0o600,
      flag: 'wx',
    })
    renameSync(tmp, resolve(dir, provider))
  } finally {
    rmSync(tmp, { force: true })
  }
}

// The job carries only this server-generated UUID. The candidate is never an active override.
const candidateFile = (id: string, env: NodeJS.ProcessEnv) =>
  resolve(directory(env), 'pending-' + id)
export function stageCandidate(id: string, key: string, env = process.env) {
  mkdirSync(directory(env), { recursive: true, mode: 0o700 })
  writeFileSync(candidateFile(id, env), key, { mode: 0o600, flag: 'wx' })
}
export const readCandidate = (id: string, env = process.env) =>
  readFileSync(candidateFile(id, env), 'utf8')
export const discardCandidate = (id: string, env = process.env) =>
  rmSync(candidateFile(id, env), { force: true })

/** LoopZero resolves these variables before the provider plugin runs, including on the first turn. */
export function refreshModelKeys() {
  for (const provider of ['openrouter', 'anthropic', 'openai'] as const) {
    const saved = storedKey(provider)
    if (saved) applyProviderKey(process.env, provider, saved.key)
  }
}
