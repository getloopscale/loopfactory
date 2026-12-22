import { describe, expect, it, vi } from 'vitest'

import { addPerson, googleAccount, isOwnerAccount, PeopleError, resolveGithubLogin } from './people'

const env = { FACTORY_OWNER_GITHUB_IDS: '10', FACTORY_OWNER_GOOGLE_EMAILS: 'boss@example.com' }

describe('googleAccount', () => {
  it('stores an address trimmed and in lower case', () => {
    expect(googleAccount('  Ana@Example.COM ')).toBe('ana@example.com')
  })
  it('refuses what is not an address', () => {
    expect(() => googleAccount('ana')).toThrow(PeopleError)
  })
})

describe('resolveGithubLogin', () => {
  it('answers the numeric id GitHub has for the login, never the login', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ id: 583231, login: 'Octocat' }))
    expect(await resolveGithubLogin('@octocat', fetchImpl)).toEqual({
      account: '583231',
      label: 'Octocat',
    })
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.github.com/users/octocat',
      expect.anything(),
    )
  })

  it('says GitHub has no such account for a 404', async () => {
    const fetchImpl = async () => new Response('', { status: 404 })
    await expect(resolveGithubLogin('nobody-here', fetchImpl)).rejects.toMatchObject({
      code: 'github_unknown',
    })
  })

  it('refuses what cannot be a login before asking GitHub', async () => {
    const fetchImpl = vi.fn()
    await expect(resolveGithubLogin('a b/../c', fetchImpl)).rejects.toMatchObject({
      code: 'invalid_account',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('names a GitHub that did not answer as unreachable', async () => {
    const fetchImpl = async () => new Response('', { status: 502 })
    await expect(resolveGithubLogin('octocat', fetchImpl)).rejects.toMatchObject({
      code: 'github_unreachable',
    })
  })
})

describe('addPerson', () => {
  const db = new Proxy({}, { get: () => () => Promise.reject(new Error('no database here')) })

  it('never stores the owner, which comes only from the environment', async () => {
    expect(isOwnerAccount('github', '10', env)).toBe(true)
    expect(isOwnerAccount('google', 'Boss@example.com', env)).toBe(true)
    for (const [provider, account] of [
      ['github', '10'],
      ['google', 'boss@example.com'],
    ] as const) {
      await expect(
        addPerson(db as never, { provider, account, label: account, role: 'pm' }, 'owner', env),
      ).rejects.toMatchObject({ code: 'is_owner' })
    }
  })

  it('never stores a GitHub login where the numeric id belongs', async () => {
    await expect(
      addPerson(
        db as never,
        { provider: 'github', account: 'octocat', label: 'octocat', role: 'pm' },
        'owner',
        env,
      ),
    ).rejects.toMatchObject({ code: 'invalid_account' })
  })
})
