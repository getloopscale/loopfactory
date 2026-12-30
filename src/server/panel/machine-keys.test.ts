import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { MACHINE_KEY_SCOPES } from '../../shared/panel'

import {
  hashKey,
  keyMatches,
  looksLikeKey,
  MachineKeyError,
  mintKey,
  neededScope,
  scopeCovers,
  scopeRefusal,
  stateOf,
  viewOf,
} from './machine-keys'

const NOW = new Date('2026-12-29T12:00:00Z')

describe('a minted key (#1756)', () => {
  it('is lfk_ and 32 random bytes, and the row holds only its sha256', () => {
    const { key, row } = mintKey(
      { name: 'staging round', scope: 'release_check', days: 30 },
      'owner:github:1',
      NOW,
    )
    expect(key).toMatch(/^lfk_[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(key.slice(4), 'base64url')).toHaveLength(32)
    expect(row.hash).toBe(createHash('sha256').update(key).digest('hex'))
    expect(JSON.stringify(row)).not.toContain(key)
    expect(JSON.stringify(row)).not.toContain(key.slice(4))
    expect(row).toMatchObject({
      name: 'staging round',
      scope: 'release_check',
      createdBy: 'owner:github:1',
    })
    expect(row.expiresAt.toISOString()).toBe('2027-01-28T12:00:00.000Z')
  })

  it('is new every time', () => {
    const a = mintKey({ name: 'a', scope: 'operator', days: 1 }, 'owner:x:1').key
    const b = mintKey({ name: 'a', scope: 'operator', days: 1 }, 'owner:x:1').key
    expect(a).not.toBe(b)
  })

  it.each([
    [{ name: ' ', scope: 'operator', days: 1 }],
    [{ name: 'x'.repeat(81), scope: 'operator', days: 1 }],
    [{ name: 'ok', scope: 'owner', days: 1 }],
    [{ name: 'ok', scope: 'operator', days: 0 }],
    [{ name: 'ok', scope: 'operator', days: 91 }],
    [{ name: 'ok', scope: 'operator', days: 1.5 }],
  ])('refuses %j', (input) => {
    expect(() => mintKey(input as never, 'owner:x:1')).toThrow(MachineKeyError)
  })

  it('expires in at most 90 days', () => {
    const { row } = mintKey({ name: 'ok', scope: 'operator', days: 90 }, 'owner:x:1', NOW)
    expect(row.expiresAt.getTime() - NOW.getTime()).toBe(90 * 24 * 3600 * 1000)
  })
})

describe('recognising a key', () => {
  it('matches only the value whose hash is stored', () => {
    const { key, row } = mintKey({ name: 'k', scope: 'operator', days: 1 }, 'owner:x:1')
    expect(keyMatches(key, row.hash)).toBe(true)
    expect(keyMatches(key + 'x', row.hash)).toBe(false)
    expect(keyMatches(key, 'not-a-hash')).toBe(false)
    expect(hashKey(key)).toBe(row.hash)
  })

  it('takes only the shape of a key for one', () => {
    expect(looksLikeKey('lfk_' + 'a'.repeat(43))).toBe(true)
    for (const value of ['lfk_short', 'ghs_' + 'a'.repeat(43), 't'.repeat(47), ''])
      expect(looksLikeKey(value)).toBe(false)
  })

  it('is active, expired or revoked', () => {
    const base = {
      id: 1,
      name: 'k',
      scope: 'operator' as const,
      hash: 'h',
      createdAt: NOW,
      revokedAt: null,
      lastUsedAt: null,
    }
    expect(stateOf({ ...base, expiresAt: new Date(NOW.getTime() + 1) }, NOW)).toBe('active')
    expect(stateOf({ ...base, expiresAt: NOW }, NOW)).toBe('expired')
    expect(stateOf({ ...base, expiresAt: new Date(NOW.getTime() + 1), revokedAt: NOW }, NOW)).toBe(
      'revoked',
    )
    const view = viewOf({ ...base, expiresAt: new Date(NOW.getTime() + 1) }, NOW)
    expect(view).not.toHaveProperty('hash')
    expect(view.state).toBe('active')
  })
})

describe('what each scope reaches', () => {
  const cases: [string, string, Record<(typeof MACHINE_KEY_SCOPES)[number], boolean>][] = [
    ['GET', '/api/panel/tasks', { self_deploy_gate: true, release_check: true, operator: true }],
    ['GET', '/api/panel/tasks/7', { self_deploy_gate: true, release_check: true, operator: true }],
    ['GET', '/api/panel/setup', { self_deploy_gate: false, release_check: true, operator: true }],
    [
      'GET',
      '/api/panel/repositories',
      { self_deploy_gate: false, release_check: true, operator: true },
    ],
    ['POST', '/api/panel/jobs', { self_deploy_gate: false, release_check: true, operator: true }],
    [
      'POST',
      '/api/panel/tasks/7/approve',
      { self_deploy_gate: false, release_check: true, operator: true },
    ],
    [
      'POST',
      '/api/panel/repositories/o/r/checks/prove',
      { self_deploy_gate: false, release_check: true, operator: true },
    ],
    [
      'PUT',
      '/api/panel/repositories/o/r',
      { self_deploy_gate: false, release_check: true, operator: true },
    ],
    // A round's journeys and canary save a repository and prove its checks, nothing else of it.
    [
      'POST',
      '/api/panel/repositories/o/r/recipe',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'POST',
      '/api/panel/repositories/o/r/doctor/repair',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'POST',
      '/api/panel/repositories/o/r/adjustments/3/undo',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'DELETE',
      '/api/panel/repositories/o/r',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'GET',
      '/api/panel/repositories/o/r/doctor',
      { self_deploy_gate: false, release_check: true, operator: true },
    ],
    [
      'POST',
      '/api/agents/assist-setup',
      { self_deploy_gate: false, release_check: true, operator: false },
    ],
    [
      'POST',
      '/api/panel/people',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'POST',
      '/api/panel/provider-account',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'POST',
      '/api/panel/tasks/7/cancel',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    // The panel's chat, on either model (#1816); a page's guide stays the owner's.
    ['POST', '/api/agents/chat', { self_deploy_gate: false, release_check: true, operator: false }],
    [
      'POST',
      '/api/agents/chat-codex',
      { self_deploy_gate: false, release_check: true, operator: false },
    ],
    ['GET', '/api/agents/chat', { self_deploy_gate: false, release_check: false, operator: false }],
    // The approval of the change a chat turn asks for, and the reconnect to its run (#1816).
    [
      'POST',
      '/api/agents/chat/approve/appr_1',
      { self_deploy_gate: false, release_check: true, operator: false },
    ],
    [
      'POST',
      '/api/agents/chat-codex/approve/appr_1',
      { self_deploy_gate: false, release_check: true, operator: false },
    ],
    [
      'GET',
      '/api/agents/chat/runs/run_1/stream',
      { self_deploy_gate: false, release_check: true, operator: false },
    ],
    [
      'POST',
      '/api/agents/chat/approve/appr_1/x',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'POST',
      '/api/agents/chat/feedback',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'POST',
      '/api/agents/guide-board',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'GET',
      '/api/panel/machine-keys',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'POST',
      '/api/panel/machine-keys',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'DELETE',
      '/api/panel/machine-keys/1',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'POST',
      '/api/panel/login',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'GET',
      '/api/panel/auth/github/start',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    [
      'POST',
      '/api/panel/claude/login',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
    // The business board (#1859): its reads and the answer to an agent's question, nothing else of it.
    ['GET', '/api/requests', { self_deploy_gate: false, release_check: true, operator: true }],
    [
      'GET',
      '/api/requests/rounds/3',
      { self_deploy_gate: false, release_check: true, operator: true },
    ],
    [
      'POST',
      '/api/requests/897/answer',
      { self_deploy_gate: false, release_check: true, operator: true },
    ],
    [
      'POST',
      '/api/requests/897/answer/x',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'POST',
      '/api/requests/7/priority',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    [
      'POST',
      '/api/requests/plans/2/issues',
      { self_deploy_gate: false, release_check: false, operator: true },
    ],
    ['GET', '/api/requestsx', { self_deploy_gate: false, release_check: false, operator: false }],
    [
      'POST',
      '/webhooks/github',
      { self_deploy_gate: false, release_check: false, operator: false },
    ],
  ]
  it.each(cases)('%s %s', (method, path, expected) => {
    for (const scope of MACHINE_KEY_SCOPES)
      expect([scope, scopeCovers(scope, method, path)]).toEqual([scope, expected[scope]])
  })

  it('names the narrowest scope a request needs, or none for what only the owner does', () => {
    expect(neededScope('GET', '/api/panel/tasks')).toBe('self_deploy_gate')
    expect(neededScope('GET', '/api/panel/setup')).toBe('release_check')
    expect(neededScope('POST', '/api/panel/people')).toBe('operator')
    expect(neededScope('POST', '/api/panel/machine-keys')).toBeUndefined()
  })

  it('refuses naming the scope the key has and the one it lacks', () => {
    const key = { name: 'round', scope: 'release_check' as const }
    expect(scopeRefusal(key, 'POST', '/api/panel/people')).toBe(
      'the key round has the scope release_check and lacks the scope operator',
    )
    expect(scopeRefusal(key, 'GET', '/api/panel/machine-keys')).toContain(
      'only the owner signed in with an account',
    )
  })
})
