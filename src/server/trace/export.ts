/**
 * Posts an OTLP JSON payload to Looptrace. Only the `export-trace` job calls it:
 * a run never waits for the export. The endpoint is the complete traces URL, `/v1/traces` included.
 */

import { isIP } from 'node:net'

export type TraceEnv = Record<string, string | undefined>

const VARIABLE = 'FACTORY_TRACE_ENDPOINT'

const privateIPv4 = (host: string): boolean => {
  const [a, b] = host.split('.').map(Number) as [number, number]
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

const privateIPv6 = (host: string): boolean => host === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(host)

/** A host plain HTTP may reach: localhost, loopback or a private address, never a name DNS would resolve. */
export const privateHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost') return true
  const family = isIP(host)
  if (family === 4) return privateIPv4(host)
  return family === 6 && privateIPv6(host)
}

const parseEndpoint = (value: string): URL => {
  try {
    return new URL(value)
  } catch {
    throw new Error(`${VARIABLE} is not a URL`)
  }
}

/**
 * The traces URL, or undefined when none is set. The token and spans that hold private code go there, so it
 * must be `https:`, or `http:` only to a loopback or private address; anything else throws, naming the variable.
 */
export const traceEndpoint = (env: TraceEnv = process.env): string | undefined => {
  const value = env.FACTORY_TRACE_ENDPOINT?.trim()
  if (!value) return undefined
  const url = parseEndpoint(value)
  if (url.protocol === 'https:') return value
  if (url.protocol === 'http:' && privateHost(url.hostname)) return value
  throw new Error(
    `${VARIABLE} must be https, or http only to a loopback or private address: ${url.protocol}//${url.host}`,
  )
}

/** Throws on any answer but a 2xx, so the queue retries the job. With no endpoint set, sends nothing. */
export async function exportTrace(
  payload: unknown,
  env: TraceEnv = process.env,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const url = traceEndpoint(env)
  if (!url) return false
  const token = env.FACTORY_TRACE_TOKEN?.trim()
  const response = await send(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`the trace endpoint answered ${response.status}`)
  return true
}
