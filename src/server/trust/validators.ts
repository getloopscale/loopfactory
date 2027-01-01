/**
 * The factory's own secret validators (#1958): the one place they are declared. The trust layer's catalog masks
 * common credentials, but not the factory's own, and those are what a leak from the factory would carry. The
 * `trust-validators` cron syncs this list to the tenant (`sync.ts`).
 *
 * Every pattern is written for RE2, which the trust layer runs: no backreference, no lookahead or lookbehind.
 * Every name starts with `FACTORY_VALIDATOR_PREFIX`, which is how the sync knows a validator is the factory's: one
 * without it is never touched.
 */

import type { TrustValidatorSpec } from './client'

/** The mark of a validator the factory created. */
export const FACTORY_VALIDATOR_PREFIX = 'loopfactory-'

export type FactoryValidator = {
  name: string
  /** The RE2 pattern of the secret, with no flags. */
  pattern: string
  /** A fake secret of the validator's kind, for `POST validators:test` and the unit tests. */
  sample: () => string
}

/**
 * A fake secret: the prefix, then `length` characters drawn in turn from `alphabet`. Built at runtime so that no
 * token-shaped literal sits in the source for a secret scanner to stop.
 */
export function fakeSecret(prefix: string, alphabet: string, length: number): string {
  let body = ''
  for (let i = 0; i < length; i++) body += alphabet[(i * 7) % alphabet.length]
  return `${prefix}${body}`
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const BASE64URL = `${ALNUM}-_`
const HEX = '0123456789abcdef'

export const FACTORY_VALIDATORS: readonly FactoryValidator[] = [
  {
    // The panel's machine keys: `lfk_` and 32 random bytes in base64url (`panel/machine-keys.ts`).
    name: `${FACTORY_VALIDATOR_PREFIX}machine-key`,
    pattern: '\\blfk_[A-Za-z0-9_-]{43}',
    sample: () => fakeSecret('lfk_', BASE64URL, 43),
  },
  {
    // The LoopScale Console's keys: the LoopTrace and trust main and delete keys.
    name: `${FACTORY_VALIDATOR_PREFIX}console-key`,
    pattern: '\\bloopscale_live_[A-Za-z0-9_-]{16,}',
    sample: () => fakeSecret('loopscale_live_', BASE64URL, 32),
  },
  {
    // A GitHub App installation token.
    name: `${FACTORY_VALIDATOR_PREFIX}github-installation-token`,
    pattern: '\\bghs_[A-Za-z0-9]{36}\\b',
    sample: () => fakeSecret('ghs_', ALNUM, 36),
  },
  {
    // The E2B key the sandboxes run under.
    name: `${FACTORY_VALIDATOR_PREFIX}e2b-key`,
    pattern: '\\be2b_[A-Za-z0-9]{20,}',
    sample: () => fakeSecret('e2b_', HEX, 40),
  },
  {
    // Anthropic: API keys, OAuth tokens of a Claude login (`factory/claude-token.ts`) and admin keys.
    name: `${FACTORY_VALIDATOR_PREFIX}anthropic-key`,
    pattern: '\\bsk-ant-(?:api03|oat01|admin01)-[A-Za-z0-9_-]{60,}',
    sample: () => fakeSecret('sk-ant-api03-', BASE64URL, 95),
  },
  {
    // OpenRouter, which the LoopCode harness runs through.
    name: `${FACTORY_VALIDATOR_PREFIX}openrouter-key`,
    pattern: '\\bsk-or-v1-[a-f0-9]{64}\\b',
    sample: () => fakeSecret('sk-or-v1-', HEX, 64),
  },
  {
    // OpenAI project and service-account keys, which the Codex harness runs under.
    name: `${FACTORY_VALIDATOR_PREFIX}openai-key`,
    pattern: '\\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,}',
    sample: () => fakeSecret('sk-proj-', BASE64URL, 48),
  },
]

/**
 * The validator sent to the service: the declaration without its sample, as a `regex-match` spec that replaces what
 * it matches with the validator's name in brackets (`[loopfactory-machine-key]`), so a masked secret says what it was.
 */
export const specOf = ({ name, pattern }: FactoryValidator): TrustValidatorSpec => ({
  name,
  spec: { kind: 'regex-match', pattern, action: 'modify', replacement: `[${name}]` },
})
