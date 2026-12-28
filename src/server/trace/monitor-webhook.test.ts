import { describe, expect, it } from 'vitest'

import {
  generateSecret,
  openSecret,
  sealSecret,
  signMessage,
  TOLERANCE_SECONDS,
  verifyMessage,
} from './monitor-webhook'

const NOW = 1_798_460_000

describe('verifyMessage', () => {
  const secret = generateSecret()
  const message = { id: 'msg_1', timestamp: String(NOW), body: '{"type":"monitor.breached"}' }

  it('accepts the signature of the Standard Webhooks reference vector', () => {
    // From the Standard Webhooks specification's own example, which LoopTrace signs the same way.
    const reference = {
      id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
      timestamp: '1614265330',
      body: '{"test": 2432232314}',
    }
    const signature = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
    expect(
      verifyMessage(
        'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        { ...reference, signature },
        1614265330,
      ),
    ).toEqual({ ok: true })
  })

  it('accepts a message signed with the secret within the tolerance', () => {
    const signature = signMessage(secret, message)
    expect(verifyMessage(secret, { ...message, signature }, NOW + TOLERANCE_SECONDS)).toEqual({
      ok: true,
    })
  })

  it('accepts one matching signature among several', () => {
    const signature = `v1,${Buffer.alloc(32).toString('base64')} ${signMessage(secret, message)}`
    expect(verifyMessage(secret, { ...message, signature }, NOW)).toEqual({ ok: true })
  })

  it('refuses another secret, a changed body and a header that is not a v1 signature', () => {
    const signature = signMessage(generateSecret(), message)
    expect(verifyMessage(secret, { ...message, signature }, NOW)).toEqual({
      ok: false,
      reason: 'signature',
    })
    const good = signMessage(secret, message)
    expect(
      verifyMessage(secret, { ...message, body: '{"type":"other"}', signature: good }, NOW),
    ).toEqual({ ok: false, reason: 'signature' })
    expect(verifyMessage(secret, { ...message, signature: 'v2,abc' }, NOW)).toEqual({
      ok: false,
      reason: 'signature',
    })
  })

  it('refuses a signed message older or newer than five minutes', () => {
    const signature = signMessage(secret, message)
    expect(verifyMessage(secret, { ...message, signature }, NOW + TOLERANCE_SECONDS + 1)).toEqual({
      ok: false,
      reason: 'stale',
    })
    expect(verifyMessage(secret, { ...message, signature }, NOW - TOLERANCE_SECONDS - 1)).toEqual({
      ok: false,
      reason: 'stale',
    })
  })
})

describe('sealSecret', () => {
  const key = 'k'.repeat(40)

  it('opens what it sealed, and the sealed text does not hold the secret', () => {
    const secret = generateSecret()
    const sealed = sealSecret(secret, key)
    expect(sealed).not.toContain(secret.slice('whsec_'.length))
    expect(openSecret(sealed, key)).toBe(secret)
  })

  it('refuses another key', () => {
    const sealed = sealSecret(generateSecret(), key)
    expect(() => openSecret(sealed, 'o'.repeat(40))).toThrow()
  })
})
