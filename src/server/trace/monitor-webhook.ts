import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

import { z } from 'zod'

/**
 * A LoopTrace monitor delivers a breach as a Standard Webhooks message (https://www.standardwebhooks.com), as
 * loop-trace `monitor-webhook.ts` sends it at `c0f0f305`: the headers `webhook-id`, `webhook-timestamp` and
 * `webhook-signature`, where the signature is `v1,<base64 HMAC-SHA256>` of `<id>.<timestamp>.<body>` keyed by the
 * base64 bytes after `whsec_`. The pure pieces live here: the secret, the check of a message, the payload, and
 * the sealing of the secret at rest. Nothing here reads the network, the database or the environment.
 */

export const SECRET_PREFIX = 'whsec_'
const SECRET_BYTES = 32
const SECRET_MIN_BYTES = 24
const SECRET_MAX_BYTES = 64

/** How old a message may be, or how far ahead: the Standard Webhooks default, and what LoopTrace signs within. */
export const TOLERANCE_SECONDS = 300

/** A new secret for one monitor: `whsec_` and 32 random bytes in base64. */
export function generateSecret(): string {
  return SECRET_PREFIX + randomBytes(SECRET_BYTES).toString('base64')
}

/** The key bytes of a `whsec_` secret, or null for anything else. */
function keyOf(secret: string): Buffer | null {
  if (!secret.startsWith(SECRET_PREFIX)) return null
  const encoded = secret.slice(SECRET_PREFIX.length)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const key = Buffer.from(encoded, 'base64')
  return key.length >= SECRET_MIN_BYTES && key.length <= SECRET_MAX_BYTES ? key : null
}

export type WebhookMessage = { id: string; timestamp: string; body: string }

const hmac = (key: Buffer, m: WebhookMessage) =>
  createHmac('sha256', key).update(`${m.id}.${m.timestamp}.${m.body}`).digest()

/** The `webhook-signature` of a message. Tests sign with it; the factory only verifies. */
export function signMessage(secret: string, message: WebhookMessage): string {
  const key = keyOf(secret)
  if (!key) throw new Error('the webhook secret is not a whsec_ secret of 24 to 64 bytes')
  return `v1,${hmac(key, message).toString('base64')}`
}

export type Verification = { ok: true } | { ok: false; reason: 'signature' | 'stale' }

/**
 * Whether a message is signed with `secret` and was sent within `TOLERANCE_SECONDS` of `nowSeconds`. The header
 * may carry several signatures separated by spaces; one that matches is enough. Each is compared in constant time.
 */
export function verifyMessage(
  secret: string,
  message: WebhookMessage & { signature: string },
  nowSeconds: number,
): Verification {
  const key = keyOf(secret)
  if (!key) return { ok: false, reason: 'signature' }
  const expected = hmac(key, message)
  const signed = message.signature.split(' ').some((part) => {
    const [version, value] = part.split(',', 2)
    if (version !== 'v1' || value === undefined) return false
    const given = Buffer.from(value, 'base64')
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
  if (!signed) return { ok: false, reason: 'signature' }
  const sent = Number(message.timestamp)
  if (!/^\d+$/.test(message.timestamp) || Math.abs(nowSeconds - sent) > TOLERANCE_SECONDS) {
    return { ok: false, reason: 'stale' }
  }
  return { ok: true }
}

/** The event LoopTrace names a breach with (`BREACH_EVENT` in loop-trace `monitor-alert-store.ts`). */
export const BREACH_EVENT = 'monitor.breached'

/**
 * Only what the factory needs to find the monitor, before the signature is checked. Anything else in the body is
 * read only after it.
 */
export const monitorOfSchema = z.object({ data: z.object({ monitorId: z.string().min(1) }) })

/**
 * The breach of a window monitor, as loop-trace `monitor-alerts.ts` builds it at `c0f0f305`: the share of
 * breaching traces among the last `windowSize` (`value`), and the breaching traces themselves (at most 100). A
 * monitor of single traces (`mode: 'trace'`) is never one the factory creates.
 */
export const breachSchema = z.object({
  type: z.literal(BREACH_EVENT),
  timestamp: z.string(),
  data: z.object({
    monitorId: z.string().min(1),
    evaluatorName: z.string(),
    mode: z.literal('window'),
    value: z.number().nullable(),
    rateThreshold: z.number(),
    windowSize: z.number().int().positive(),
    evaluatedCount: z.number().int().nonnegative(),
    breachCount: z.number().int().nonnegative(),
    traceIds: z.array(z.string()),
  }),
})
export type Breach = z.infer<typeof breachSchema>

const SEAL_VERSION = 'v1'

const sealKey = (key: string) =>
  Buffer.from(hkdfSync('sha256', key, '', 'loopfactory looptrace monitor webhook secret', 32))

/** A monitor's secret as the database keeps it: AES-256-GCM under a key derived from `key`. */
export function sealSecret(secret: string, key: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', sealKey(key), iv)
  const sealed = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return `${SEAL_VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64')}`
}

/** The secret `sealSecret` sealed. Throws for another key or a sealed value that was changed. */
export function openSecret(sealed: string, key: string): string {
  const [version, payload] = sealed.split('.', 2)
  if (version !== SEAL_VERSION || payload === undefined) {
    throw new Error('a sealed webhook secret has an unknown format')
  }
  const bytes = Buffer.from(payload, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', sealKey(key), bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
}
