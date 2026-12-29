import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

import { knowledgeAllowed, type VisibilityReader } from './knowledge-allowed'

const repository = 'acme/widgets'
const token = 'token'

function reader(result: () => Promise<boolean | undefined>) {
  const fetchRepositoryPrivate = vi.fn((_repo: string, _token: string) => result())
  const deps: VisibilityReader = { fetchRepositoryPrivate }
  return { deps, fetchRepositoryPrivate }
}

function withheldLines(log: MockInstance): unknown[] {
  return log.mock.calls
    .map(([line]) => {
      try {
        return JSON.parse(String(line)) as { event?: string }
      } catch {
        return undefined
      }
    })
    .filter((entry) => entry?.event === 'knowledge_withheld')
}

describe('knowledgeAllowed: whether the agents of a task get the knowledge base', () => {
  let log: MockInstance

  beforeEach(() => {
    vi.stubEnv('GITHUB_APP_BOT_USER_ID', undefined)
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    log.mockRestore()
    vi.unstubAllEnvs()
  })

  it('allows a trusted author without reading the visibility', async () => {
    for (const authorAssociation of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      const { deps, fetchRepositoryPrivate } = reader(async () => false)
      const issue = { number: 7, authorAssociation }
      expect(await knowledgeAllowed(deps, repository, issue, token)).toBe(true)
      expect(fetchRepositoryPrivate).not.toHaveBeenCalled()
    }
    expect(withheldLines(log)).toEqual([])
  })

  it('allows an issue the factory opened, told by the argument, without reading the visibility', async () => {
    const { deps, fetchRepositoryPrivate } = reader(async () => false)
    const issue = { number: 8, authorAssociation: 'CONTRIBUTOR' }
    expect(await knowledgeAllowed(deps, repository, issue, token, true)).toBe(true)
    expect(fetchRepositoryPrivate).not.toHaveBeenCalled()
    expect(withheldLines(log)).toEqual([])
  })

  it('allows an issue the factory opened, told by the bot user id, without reading the visibility', async () => {
    vi.stubEnv('GITHUB_APP_BOT_USER_ID', '4242')
    const { deps, fetchRepositoryPrivate } = reader(async () => false)
    const issue = { number: 9, authorAssociation: 'CONTRIBUTOR', authorId: 4242 }
    expect(await knowledgeAllowed(deps, repository, issue, token)).toBe(true)
    expect(fetchRepositoryPrivate).not.toHaveBeenCalled()
    expect(withheldLines(log)).toEqual([])
  })

  it('allows a stranger on a private repository, after reading its visibility', async () => {
    const { deps, fetchRepositoryPrivate } = reader(async () => true)
    const issue = { number: 10, authorAssociation: 'NONE' }
    expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(true)
    expect(fetchRepositoryPrivate).toHaveBeenCalledWith(repository, token)
    expect(withheldLines(log)).toEqual([])
  })

  it('withholds from a stranger on a public repository, and logs it', async () => {
    const { deps, fetchRepositoryPrivate } = reader(async () => false)
    const issue = { number: 11, authorAssociation: 'NONE' }
    expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(false)
    expect(fetchRepositoryPrivate).toHaveBeenCalledWith(repository, token)
    expect(withheldLines(log)).toEqual([{ event: 'knowledge_withheld', repository, issue: 11 }])
  })

  it('takes a visibility read that throws as public', async () => {
    const { deps, fetchRepositoryPrivate } = reader(async () => {
      throw new Error('GitHub is down')
    })
    const issue = { number: 12, authorAssociation: 'NONE' }
    expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(false)
    expect(fetchRepositoryPrivate).toHaveBeenCalledWith(repository, token)
    expect(withheldLines(log)).toEqual([{ event: 'knowledge_withheld', repository, issue: 12 }])
  })

  it('takes a visibility read that returns undefined as public', async () => {
    const { deps, fetchRepositoryPrivate } = reader(async () => undefined)
    const issue = { number: 13, authorAssociation: 'NONE' }
    expect(await knowledgeAllowed(deps, repository, issue, token, false)).toBe(false)
    expect(fetchRepositoryPrivate).toHaveBeenCalledWith(repository, token)
    expect(withheldLines(log)).toEqual([{ event: 'knowledge_withheld', repository, issue: 13 }])
  })
})
