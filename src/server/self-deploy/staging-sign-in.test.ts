import { describe, expect, it } from 'vitest'

import type { MachineKeyScope } from '../../shared/panel'
import { machineSubject, type KeyLookup } from '../panel/machine-key-auth'
import { mintKey, type StoredKey } from '../panel/machine-keys'

/**
 * The gate that checks a release on staging, and the release check that uses it, are code of the release production
 * already runs, not of the release under check (#1786). So the panel of this release must accept what the gate and
 * the release check of the release production runs send. These are those requests, written out by hand: never build
 * them from `stagingHeaders` or `GATE_JOURNEYS`, which this release may change. Move `RELEASED` to a new form only in
 * a release after the one that starts sending it, once production runs that one.
 */
const RELEASED = {
  release: 'v0.46.1',
  gate: {
    scope: 'self_deploy_gate',
    requests: [
      {
        method: 'GET',
        path: '/api/panel/tasks',
        headers: (key: string) => ({ authorization: 'Bearer ' + key }),
      },
      {
        method: 'GET',
        path: '/api/panel/tasks/7',
        headers: (key: string) => ({ authorization: 'Bearer ' + key }),
      },
    ],
  },
  releaseCheck: {
    scope: 'release_check',
    requests: [
      {
        method: 'GET',
        path: '/api/panel/setup',
        headers: (key: string) => ({ authorization: 'Bearer ' + key }),
      },
      {
        method: 'GET',
        path: '/api/panel/tasks',
        headers: (key: string) => ({ authorization: 'Bearer ' + key }),
      },
    ],
  },
} as const

function keyOf(scope: MachineKeyScope) {
  const now = new Date()
  const minted = mintKey({ name: scope, scope, days: 30 }, 'owner:github:1', now)
  const stored: StoredKey = {
    ...minted.row,
    id: 1,
    createdAt: now,
    revokedAt: null,
    lastUsedAt: null,
  }
  const lookup: KeyLookup = {
    find: async (value) => (value === minted.key ? stored : undefined),
    touch: async () => {},
  }
  return { value: minted.key, lookup }
}

describe(`what the release production runs (${RELEASED.release}) sends to staging (#1786)`, () => {
  it.each(RELEASED.gate.requests)(
    'the panel accepts every request the gate of the last release sends: $method $path',
    async ({ method, path, headers }) => {
      const key = keyOf(RELEASED.gate.scope)
      const subject = await machineSubject(
        { url: path, method, headers: headers(key.value) },
        key.lookup,
        new Date(),
        () => {},
      )
      expect(subject).toMatchObject({ id: 'owner', role: 'owner' })
    },
  )

  it.each(RELEASED.releaseCheck.requests)(
    'the panel accepts every request the release check of the last release sends: $method $path',
    async ({ method, path, headers }) => {
      const key = keyOf(RELEASED.releaseCheck.scope)
      const subject = await machineSubject(
        { url: path, method, headers: headers(key.value) },
        key.lookup,
        new Date(),
        () => {},
      )
      expect(subject).toMatchObject({ id: 'owner', role: 'owner' })
    },
  )
})
