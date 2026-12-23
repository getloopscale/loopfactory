import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { gateTarget, stagingFromEnv } from './deps'

const SET = {
  FACTORY_RELEASE_CHECK_STAGING_URL: ' https://staging.example ',
  FACTORY_RELEASE_CHECK_STAGING_TOKEN: 'tok',
}

describe('the staging a round runs on', () => {
  it('is read from the address and the token, with the test repositories it names', () => {
    const env = { ...SET, FACTORY_RELEASE_CHECK_REPOSITORIES: 'o/one, o/two.js ,' }
    expect(stagingFromEnv(env)).toEqual({
      url: 'https://staging.example',
      token: 'tok',
      repositories: ['o/one', 'o/two.js'],
    })
  })

  it.each([
    ['the address', { ...SET, FACTORY_RELEASE_CHECK_STAGING_URL: '' }],
    ['the token', { ...SET, FACTORY_RELEASE_CHECK_STAGING_TOKEN: ' ' }],
  ])('is none without %s', (_name, env) => {
    expect(stagingFromEnv(env)).toBeUndefined()
  })

  it('drops a repository name that is not owner/name', () => {
    const env = {
      ...SET,
      FACTORY_RELEASE_CHECK_REPOSITORIES: 'o/one, https://x/y/z, lonely, o/two;rm',
    }
    expect(stagingFromEnv(env)?.repositories).toEqual(['o/one'])
  })
})

it('keeps gate staging separate from the long round and production', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'))
  const env = {
    ...SET,
    FACTORY_GATE_DIR: dir,
    FACTORY_GATE_TOKEN: 'gate',
    FACTORY_GATE_URL: 'https://gate.example',
    DATABASE_URL: 'postgres://localhost/production',
  }
  try {
    writeFileSync(join(dir, '.env.local'), 'PORT=3200')
    expect(() => gateTarget(env)).toThrow(/DATABASE_URL/)
    writeFileSync(join(dir, '.env.local'), 'DATABASE_URL=postgres://localhost/gate')
    expect(
      gateTarget({
        ...env,
        FACTORY_RELEASE_CHECK_STAGING_DIR: join(dir, 'unmounted'),
        FACTORY_RELEASE_CHECK_STAGING_DATABASE: 'postgres://localhost/round',
      }).access.url,
    ).toBe('https://gate.example')
    expect(() =>
      gateTarget({
        ...env,
        FACTORY_RELEASE_CHECK_STAGING_DIR: join(dir, 'unmounted'),
        FACTORY_RELEASE_CHECK_STAGING_DATABASE: 'postgres://localhost/gate',
      }),
    ).toThrow(/database/)
    const other = mkdtempSync(join(dir, 'round-'))
    writeFileSync(join(other, '.env.local'), 'PORT=3100')
    expect(() => gateTarget({ ...env, FACTORY_RELEASE_CHECK_STAGING_DIR: other })).toThrow(
      /DATABASE_URL/,
    )
    const pinned = {
      ...env,
      FACTORY_GATE_DATABASE: 'postgres://localhost/gate',
      FACTORY_RELEASE_CHECK_STAGING_DIR: other,
      FACTORY_RELEASE_CHECK_STAGING_DATABASE: 'postgres://localhost/round',
    }
    expect(gateTarget(pinned).access.url).toBe('https://gate.example')
    writeFileSync(join(other, '.env.local'), 'DATABASE_URL=postgresql://user@127.0.0.1:5432/%67ate')
    expect(() => gateTarget({ ...env, FACTORY_RELEASE_CHECK_STAGING_DIR: other })).toThrow(
      /database/,
    )
    expect(() => gateTarget(pinned)).toThrow(/database/)
    expect(() => gateTarget({ ...env, DATABASE_URL: 'postgres://localhost/%67ate' })).toThrow(
      /database/,
    )
    for (const host of [
      '127.1',
      '127.0.1',
      '2130706433',
      '0177.0.0.1',
      '0x7f000001',
      '[::ffff:127.0.0.1]',
      'localhost.',
    ]) {
      const url = `postgres://user@${host}:5432/%67ate`
      expect(() => gateTarget({ ...env, DATABASE_URL: url }), host).toThrow(/database/)
      writeFileSync(join(other, '.env.local'), 'DATABASE_URL=' + url)
      expect(() => gateTarget({ ...env, FACTORY_RELEASE_CHECK_STAGING_DIR: other }), host).toThrow(
        /database/,
      )
    }
    expect(gateTarget(env).env.FACTORY_RELEASE_CHECK_STAGING_SERVICE).toBe('aifactory-gate.service')
    expect(() => gateTarget({ ...env, FACTORY_RELEASE_CHECK_STAGING_DIR: dir })).toThrow()
    expect(() =>
      gateTarget({ ...env, FACTORY_GATE_URL: SET.FACTORY_RELEASE_CHECK_STAGING_URL }),
    ).toThrow()
    expect(() => gateTarget({ ...env, FACTORY_GATE_SERVICE: 'aifactory.service' })).toThrow()
    expect(() =>
      gateTarget({ ...env, DATABASE_URL: 'postgres://user@127.0.0.1:5432/gate' }),
    ).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps job polling and cron ticks off the gate panel', () => {
  const unit = readFileSync('ops/systemd/aifactory-gate.service', 'utf8')
  const start = unit.match(/^ExecStart=(.*)$/m)?.[1]
  expect(start).toContain('FACTORY_SERVER_ONLY=1')
  expect(start).toContain('FACTORY_WORKER_ONLY=1')
  expect(start).toContain('FACTORY_SELF_DEPLOY_MODE=off')
  expect(unit).toMatch(/^ExecStartPre=.*db:check$/m)
})
