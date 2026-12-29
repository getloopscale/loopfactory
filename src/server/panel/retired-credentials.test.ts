import { beforeEach, describe, expect, it } from 'vitest'

import { resetRetiredWarning, retiredCredentials } from './retired-credentials'

beforeEach(() => resetRetiredWarning())

describe('the credentials the panel no longer reads (#1756)', () => {
  it('says once that FACTORY_PANEL_TOKEN is ignored, without its value', () => {
    const lines: string[] = []
    const env = { FACTORY_PANEL_TOKEN: 'the-old-shared-token' }
    retiredCredentials(env, (line) => lines.push(line))
    retiredCredentials(env, (line) => lines.push(line))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('FACTORY_PANEL_TOKEN is set and ignored')
    expect(lines[0]).not.toContain('the-old-shared-token')
  })

  it('says nothing when no retired variable is set', () => {
    const lines: string[] = []
    retiredCredentials({}, (line) => lines.push(line))
    expect(lines).toEqual([])
  })

  it.each([
    ['FACTORY_RELEASE_CHECK_STAGING_TOKEN', 'FACTORY_RELEASE_CHECK_STAGING_KEY', 'release_check'],
    ['FACTORY_SELF_DEPLOY_STAGING_TOKEN', 'FACTORY_SELF_DEPLOY_STAGING_KEY', 'self_deploy_gate'],
  ])('refuses to start with only %s set, naming %s', (old, key, scope) => {
    expect(() => retiredCredentials({ [old]: 'secret-value' }, () => {})).toThrow(
      new RegExp(`${old} is no longer read: set ${key} to a machine key of scope ${scope}`),
    )
    expect(() => retiredCredentials({ [old]: 'secret-value' }, () => {})).not.toThrow(
      'secret-value',
    )
    expect(() => retiredCredentials({ [old]: 'x', [key]: 'lfk_new' }, () => {})).not.toThrow()
  })
})
