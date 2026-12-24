import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import {
  accountInfo,
  providerKey,
  saveKey,
  stageCandidate,
  withProviderKeys,
} from './provider-keys'

it('keeps candidates private and replaces only the selected environment default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keys-'))
  const env = {
    FACTORY_PROVIDER_KEYS_DIR: dir,
    E2B_API_KEY: 'original',
    OPENAI_API_KEY: 'unchanged',
  }
  try {
    stageCandidate('one', 'pending', env)
    expect(providerKey('e2b', env)).toBe('original')
    expect(accountInfo('e2b', env)).toEqual({ provider: 'e2b', lastFour: 'inal' })
    saveKey('e2b', 'first', env)
    const first = statSync(join(dir, 'e2b')).ino
    saveKey('e2b', 'second-secret', env)
    expect(statSync(join(dir, 'e2b')).ino).not.toBe(first)
    expect(withProviderKeys(env)).toMatchObject({
      E2B_API_KEY: 'second-secret',
      OPENAI_API_KEY: 'unchanged',
    })
    expect(accountInfo('e2b', env)).toEqual({
      provider: 'e2b',
      lastFour: 'cret',
      setAt: expect.any(String),
    })
    expect(readdirSync(dir).sort()).toEqual(['e2b', 'pending-one'])
    for (const file of readdirSync(dir)) expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(dir, { recursive: true })
  }
})
