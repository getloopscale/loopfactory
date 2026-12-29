import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

import { knowledgeAllowed } from './knowledge-allowed'

const repository = 'acme/widgets'
const token = 'installation-token'

/** A visibility reader that answers `result`, so no real GitHub call is made. */
function reader(result: boolean | undefined) {
  const fetchRepositoryPrivate = vi.fn(async (_repo: string, _token: string) => result)
  return { deps: { fetchRepositoryPrivate }, fetchRepositoryPrivate }
}

const withheldLine = (issue: number) =>
  JSON.stringify({ event: 'knowledge_withheld', repository, issue })

describe('knowledgeAllowed: when an issue’s author may reach the knowledge base', () => {
  let log: MockInstance<typeof console.log>

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    log.mockRestore()
    vi.unstubAllEnvs()
  })

  it('allows a trusted author without reading the visibility', async () => {
    for (const authorAssociation of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      const { deps, fetchRepositoryPrivate } = reader(false)
      const issue = { number: 7, authorAssociation }
      expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(true)
      expect(fetchRepositoryPrivate).not.toHaveBeenCalled()
    }
    expect(log).not.toHaveBeenCalled()
  })

  it('allows an issue the factory opened, passed explicitly, without reading the visibility', async () => {
    const { deps, fetchRepositoryPrivate } = reader(false)
    const issue = { number: 8, authorAssociation: 'CONTRIBUTOR' }
    expect(await knowledgeAllowed(deps, repository, issue, token, true)).toBe(true)
    expect(fetchRepositoryPrivate).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('allows an issue whose author id is the factory’s bot user id, without reading the visibility', async () => {
    vi.stubEnv('GITHUB_APP_BOT_USER_ID', '4242')
    const { deps, fetchRepositoryPrivate } = reader(false)
    const issue = { number: 9, authorAssociation: 'CONTRIBUTOR', authorId: 4242 }
    expect(await knowledgeAllowed(deps, repository, issue, token)).toBe(true)
    expect(fetchRepositoryPrivate).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('allows a stranger on a private repository, after reading its visibility', async () => {
    const { deps, fetchRepositoryPrivate } = reader(true)
    const issue = { number: 10, authorAssociation: 'NONE' }
    expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(true)
    expect(fetchRepositoryPrivate).toHaveBeenCalledTimes(1)
    expect(fetchRepositoryPrivate).toHaveBeenCalledWith(repository, token)
    expect(log).not.toHaveBeenCalled()
  })

  it('withholds it from a stranger on a public repository, and logs knowledge_withheld', async () => {
    const { deps, fetchRepositoryPrivate } = reader(false)
    const issue = { number: 11, authorAssociation: 'NONE' }
    expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(false)
    expect(fetchRepositoryPrivate).toHaveBeenCalledWith(repository, token)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(withheldLine(11))
  })

  it('takes a visibility read that fails as public, and withholds it', async () => {
    const fetchRepositoryPrivate = vi.fn(async (): Promise<boolean | undefined> => {
      throw new Error('GitHub is down')
    })
    const issue = { number: 12, authorAssociation: 'NONE' }
    expect(
      await knowledgeAllowed({ fetchRepositoryPrivate }, repository, issue, token, false),
    ).toBe(false)
    expect(fetchRepositoryPrivate).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(withheldLine(12))
  })

  it('takes a visibility that could not be read (undefined) as public, and withholds it', async () => {
    const { deps, fetchRepositoryPrivate } = reader(undefined)
    const issue = { number: 13, authorAssociation: 'NONE' }
    expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(false)
    expect(fetchRepositoryPrivate).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(withheldLine(13))
  })

  it('allows an issue whose reader does not say who the author is (a Linear item), without reading the visibility', async () => {
    const { deps, fetchRepositoryPrivate } = reader(false)
    expect(await knowledgeAllowed(deps, repository, { number: 14 }, token, false)).toBe(true)
    expect(fetchRepositoryPrivate).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })
})
