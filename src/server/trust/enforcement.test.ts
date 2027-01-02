import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { secretsAdded } from '../factory/security-scan'
import { redactSecrets } from '../factory/transcript'

import { TrustRateLimited } from './client'
import {
  ENFORCEMENT_DIRECTIONS,
  ENFORCEMENT_JOB,
  ENFORCEMENT_POLICIES,
  enforcementEvent,
  enforcementEventSchema,
  enforcementRequest,
  type EnforcementPolicy,
  queueEnforcement,
  sendEnforcement,
  type EnqueueEnforcement,
} from './enforcement'

const ON = {
  FACTORY_TRUST_BASE_URL: 'http://127.0.0.1:1/v1/trust',
  // A fake console key, built at run time so no credential-shaped literal is in the source.
  FACTORY_TRUST_TOKEN: ['loopscale', 'live', 's3cr3tvalue'.repeat(3)].join('_'),
}
const AT = new Date('2026-12-31T10:00:00.000Z')

describe('enforcementEvent', () => {
  it('is the event the job queues: kind, policy, task or session, a key and a time', () => {
    expect(enforcementEvent('redact_secrets', { taskId: 3 }, '3/8', AT)).toEqual({
      idempotencyKey: 'redact_secrets/3/8',
      kind: 'rewrite',
      policy: 'redact_secrets',
      source: 'loopfactory',
      taskId: 3,
      occurredAt: '2026-12-31T10:00:00.000Z',
    })
    const block = enforcementEvent('only_tools', { sessionId: 'run-1' }, 'run-1/t', AT)
    expect(block).toMatchObject({ kind: 'block', sessionId: 'run-1' })
    expect(enforcementEventSchema.parse(block)).toEqual(block)
  })
})

describe('enforcementRequest (#2039)', () => {
  it('maps kind to decision, policy to validatorName, source to category, and adds direction and a marker', () => {
    const event = enforcementEvent('redact_secrets', { taskId: 3 }, '3/8', AT)
    expect(enforcementRequest(event)).toEqual({
      decision: 'modify',
      direction: 'output',
      redacted: '[modify] redact_secrets/3/8',
      validatorName: 'redact_secrets',
      category: 'loopfactory',
    })
  })

  it.each(Object.keys(ENFORCEMENT_POLICIES) as EnforcementPolicy[])(
    '%s: a block or a modify, its leg, and a marker of ids only',
    (policy) => {
      const request = enforcementRequest(
        enforcementEvent(policy, { sessionId: 'run-9' }, 'run-9/toolu_z', AT),
      )
      expect(request.decision).toBe(ENFORCEMENT_POLICIES[policy] === 'block' ? 'block' : 'modify')
      expect(request.direction).toBe(ENFORCEMENT_DIRECTIONS[policy])
      expect(['input', 'tool_input', 'output', 'tool_output']).toContain(request.direction)
      expect(request.redacted).toBe(`[${request.decision}] ${policy}/run-9/toolu_z`)
      expect(request.redacted.length).toBeGreaterThan(0)
      expect(request.redacted.length).toBeLessThanOrEqual(1024)
      expect(request.validatorName).toBe(policy)
      expect(Object.keys(request).sort()).toEqual(
        ['category', 'decision', 'direction', 'redacted', 'validatorName'].sort(),
      )
    },
  )

  it('keeps the longest key under the marker limit', () => {
    const request = enforcementRequest(
      enforcementEvent('public_text', { taskId: 1 }, 'k'.repeat(300 - 'public_text/'.length), AT),
    )
    expect(request.redacted.length).toBeLessThanOrEqual(1024)
  })
})

describe('queueEnforcement', () => {
  const event = enforcementEvent('public_text', { taskId: 5 }, 'question/2', AT)

  it('queues the job under the event key when the trust layer is on', async () => {
    const enqueue = vi.fn<EnqueueEnforcement>(async () => 'job-1')
    expect(await queueEnforcement(event, ON, enqueue)).toBe(true)
    expect(enqueue).toHaveBeenCalledWith({
      name: ENFORCEMENT_JOB,
      input: event,
      idempotencyKey: 'public_text/question/2',
    })
  })

  it('queues nothing when the trust layer is off or misconfigured', async () => {
    const enqueue = vi.fn<EnqueueEnforcement>(async () => 'job-1')
    expect(await queueEnforcement(event, {}, enqueue)).toBe(false)
    expect(
      await queueEnforcement(
        event,
        { ...ON, FACTORY_TRUST_BASE_URL: 'https://x.example/' },
        enqueue,
      ),
    ).toBe(false)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('never throws when the queue cannot take it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const enqueue = vi.fn<EnqueueEnforcement>(async () => {
      throw new Error('database down')
    })
    expect(await queueEnforcement(event, ON, enqueue)).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})

describe('sendEnforcement', () => {
  const event = enforcementEvent('overlay_gate', { sessionId: 'overlay-adjustment/4' }, 'x', AT)

  it('posts the request the document declares as its JSON body (#2039)', async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ ok: true }, { status: 201 }))
    expect(await sendEnforcement(event, { env: ON, send })).toBe(true)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:1/v1/trust/enforcement-events')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      decision: 'block',
      direction: 'input',
      redacted: '[block] overlay_gate/x',
      validatorName: 'overlay_gate',
      category: 'loopfactory',
    })
  })

  it('refuses a queued event outside the schema, sending nothing', async () => {
    const send = vi.fn<typeof fetch>()
    await expect(
      sendEnforcement({ ...event, kind: 'allow' } as never, { env: ON, send }),
    ).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })

  it('sends nothing once the trust layer is off', async () => {
    const send = vi.fn<typeof fetch>()
    expect(await sendEnforcement(event, { env: {}, send })).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('throws the rate limit, for the job to wait', async () => {
    const send = vi.fn<typeof fetch>(
      async () => new Response('{}', { status: 429, headers: { 'retry-after': '3' } }),
    )
    await expect(sendEnforcement(event, { env: ON, send })).rejects.toBeInstanceOf(TrustRateLimited)
  })
})

describe('the files of #1960', () => {
  // Fixtures build their fake keys at run time: a credential-shaped literal in the source is flagged by the
  // factory's own scan (CWE-798) whether or not it is real.
  const FILES = [
    'src/server/trust/enforcement.ts',
    'src/server/trust/enforcement.test.ts',
    'src/server/trust/enforcement-flow.test.ts',
    'src/server/jobs/report-enforcement.ts',
    'src/server/factory/transcript-store.test.ts',
  ]

  it.each(FILES)('%s holds no credential-shaped literal', (file) => {
    const source = readFileSync(join(process.cwd(), file), 'utf8')
    const lines = source.split('\n')
    const patch = [`+++ b/${file}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)]
    expect(secretsAdded(patch.join('\n'))).toEqual([])
    // `redactSecrets` also knows the console's `loopscale_live_` keys, which the scan does not.
    expect(lines.filter((line) => redactSecrets(line) !== line)).toEqual([])
  })
})
