import { execFile } from 'node:child_process'

import { z } from 'zod'
import type { KeyProvider } from '../../shared/panel'
import type { KeyCheck, Probes } from './setup'

const ASK_MS = 4_000

/**
 * What `docker ps` answered, as the Setup page reads it: the factory's sandboxes running now, or why the
 * daemon could not be asked. The reason is what the server's own process met, which is what an agent's run
 * meets too. It is always a sentence of the factory's own: what docker printed can name an endpoint with
 * its credentials, so it is only recognised, never repeated.
 */
export function dockerAnswer(
  error: (Error & { code?: unknown; killed?: boolean }) | null,
  stdout: string,
  stderr: string,
): { running: number } | { down: string } {
  if (!error) {
    return { running: stdout.split('\n').filter((n) => n.startsWith('factory-sbx-')).length }
  }
  if (error.code === 'ENOENT') return { down: "the docker command is not on the server's PATH" }
  if (error.killed) return { down: `no answer within ${ASK_MS / 1000} s` }
  const said = `${stderr}\n${error.message}`
  if (/permission denied/i.test(said)) {
    return { down: "the factory's service user may not open the Docker socket" }
  }
  if (/cannot connect to the docker daemon|is the docker daemon running/i.test(said)) {
    return { down: 'the Docker daemon is not running, or its socket is not where the client looks' }
  }
  return { down: 'docker ps failed' }
}

/** Sandboxes are labelled when they are made, which is how they are told from any other container. */
const dockerRunning = () =>
  new Promise<{ running: number } | { down: string }>((resolve) => {
    execFile(
      'docker',
      ['ps', '--filter', 'label=loopfactory.sandbox', '--format', '{{.Names}}'],
      { timeout: ASK_MS },
      (error, stdout, stderr) => resolve(dockerAnswer(error, stdout, stderr)),
    )
  })

/** What the key can still spend: the credit bought minus what was used. Nothing when OpenRouter does not say. */
export async function openrouterCredit(
  key: string,
  ask: typeof fetch = fetch,
): Promise<number | undefined> {
  try {
    const res = await ask('https://openrouter.ai/api/v1/credits', {
      headers: { authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(ASK_MS),
    })
    if (!res.ok) return undefined
    const { data } = (await res.json()) as {
      data?: { total_credits?: number; total_usage?: number }
    }
    if (typeof data?.total_credits !== 'number' || typeof data.total_usage !== 'number')
      return undefined
    return data.total_credits - data.total_usage
  } catch {
    return undefined
  }
}

/** The longest part of a provider's answer the page shows. */
const SAID_MAX = 200

/**
 * What a provider said when it refused a key, as one short line: its `error.message` when the body has one,
 * with the key itself cut out should the provider repeat it. Nothing when it said nothing readable.
 */
export function providerSaid(body: string, key: string): string | undefined {
  let said: unknown
  try {
    const data = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown } | null
    said = data?.error?.message ?? data?.message
  } catch {
    return undefined
  }
  if (typeof said !== 'string') return undefined
  const line = said.split(key).join('[key]').replace(/\s+/g, ' ').trim()
  if (!line) return undefined
  return line.length > SAID_MAX ? `${line.slice(0, SAID_MAX - 1)}…` : line
}

/**
 * Whether OpenRouter takes the key (`GET /api/v1/key`): accepted, refused with HTTP 401 and what it said, or
 * nothing when it could not be asked or answered anything else, which says nothing about the key.
 */
export async function openrouterKey(
  key: string,
  ask: typeof fetch = fetch,
): Promise<KeyCheck | undefined> {
  const result = await checkProviderKey('openrouter', key, process.env, ask)
  return result?.state === 'refused' && result.status !== 401 ? undefined : result
}

export const realProbes: Probes = {
  docker: dockerRunning,
  openrouterCredit: (key) => openrouterCredit(key),
  openrouterKey: (key) => openrouterKey(key),
}

const identifier = z.string().trim().min(1)
const confirmation = {
  e2b: z.array(z.object({ sandboxID: identifier })),
  openrouter: z.object({ data: z.object({ label: identifier, usage: z.number() }) }),
  anthropic: z.object({
    data: z.array(z.object({ type: z.literal('model'), id: identifier })),
    has_more: z.boolean(),
  }),
  openai: z.object({
    object: z.literal('list'),
    data: z.array(z.object({ object: z.literal('model'), id: identifier })),
  }),
  vercel: z.object({ id: identifier, accountId: identifier }),
}

/** A candidate must get a positive answer. Never follow a redirect with a provider header. */
export async function checkProviderKey(
  provider: KeyProvider,
  key: string,
  env = process.env,
  ask: typeof fetch = fetch,
): Promise<KeyCheck | undefined> {
  const bearer = { authorization: `Bearer ${key}` }
  const requests: Record<KeyProvider, [string, Record<string, string>]> = {
    openrouter: ['https://openrouter.ai/api/v1/key', bearer],
    anthropic: [
      'https://api.anthropic.com/v1/models?limit=1',
      { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    ],
    openai: ['https://api.openai.com/v1/models', bearer],
    e2b: ['https://api.e2b.dev/v2/sandboxes?limit=1', { 'x-api-key': key }],
    vercel: [
      `https://api.vercel.com/v9/projects/${encodeURIComponent(env.VERCEL_PROJECT_ID ?? '')}?teamId=${encodeURIComponent(env.VERCEL_TEAM_ID ?? '')}`,
      bearer,
    ],
  }
  const [url, headers] = requests[provider]
  try {
    const res = await ask(url, { headers, redirect: 'error', signal: AbortSignal.timeout(ASK_MS) })
    if (res.ok) {
      if (res.status !== 200) return undefined
      const body: unknown = await res.json()
      if (provider === 'vercel') {
        const project = confirmation.vercel.safeParse(body)
        if (
          !project.success ||
          project.data.id !== env.VERCEL_PROJECT_ID ||
          project.data.accountId !== env.VERCEL_TEAM_ID
        )
          return undefined
      } else if (!confirmation[provider].safeParse(body).success) return undefined
      return { state: 'accepted' }
    }
    const said = providerSaid(await res.text(), key)
    return { state: 'refused', status: res.status, said }
  } catch {
    return undefined
  }
}
