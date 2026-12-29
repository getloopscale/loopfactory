import { describe, expect, it } from 'vitest'

import { stagingFromEnv } from './deps'

const SET = {
  FACTORY_RELEASE_CHECK_STAGING_URL: ' https://staging.example ',
  FACTORY_RELEASE_CHECK_STAGING_KEY: 'lfk_key',
}

describe('the staging a round runs on', () => {
  it('is read from the address and the machine key, with the test repositories it names', () => {
    const env = { ...SET, FACTORY_RELEASE_CHECK_REPOSITORIES: 'o/one, o/two.js ,' }
    expect(stagingFromEnv(env)).toEqual({
      url: 'https://staging.example',
      key: 'lfk_key',
      repositories: ['o/one', 'o/two.js'],
    })
  })

  it.each([
    ['the address', { ...SET, FACTORY_RELEASE_CHECK_STAGING_URL: '' }],
    ['the key', { ...SET, FACTORY_RELEASE_CHECK_STAGING_KEY: ' ' }],
    [
      'the key, even with the retired token set',
      {
        FACTORY_RELEASE_CHECK_STAGING_URL: SET.FACTORY_RELEASE_CHECK_STAGING_URL,
        FACTORY_RELEASE_CHECK_STAGING_TOKEN: 'old',
      },
    ],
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
