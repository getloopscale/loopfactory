import { describe, expect, it } from 'vitest'

import type { FetchLike } from './app'
import { createIssuesApi, issueOpener } from './issues-api'
import { RateLimited } from './rate-limit'

type Call = { url: string; method: string; auth: string; body: unknown }

function serve(status: number, body: unknown = {}) {
  const calls: Call[] = []
  const fetch: FetchLike = async (url, init) => {
    const headers = init?.headers as Record<string, string>
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers.authorization,
      body: JSON.parse(String(init?.body ?? 'null')),
    })
    return new Response(JSON.stringify(body), { status })
  }
  return { api: createIssuesApi(fetch), calls }
}

describe('creating an issue', () => {
  it('posts the issue with its labels and milestone, with the repository token', async () => {
    const { api, calls } = serve(201, { number: 12, html_url: 'https://github.com/o/r/issues/12' })

    const created = await api.createIssue('o/r', 'tok', {
      title: 'Add truncate',
      body: 'Do it',
      labels: ['factory'],
      milestone: 3,
    })

    expect(created).toEqual({ number: 12, url: 'https://github.com/o/r/issues/12' })
    expect(calls[0]).toEqual({
      url: 'https://api.github.com/repos/o/r/issues',
      method: 'POST',
      auth: 'Bearer tok',
      body: { title: 'Add truncate', body: 'Do it', labels: ['factory'], milestone: 3 },
    })
  })

  it('says what GitHub answered when it refuses', async () => {
    const { api } = serve(403, { message: 'no' })
    await expect(api.createIssue('o/r', 't', { title: 'x', body: '' })).rejects.toThrow(
      /GitHub answered 403 creating an issue on o\/r: .*no/,
    )
  })
})

describe('labels and milestones', () => {
  const label = { name: 'factory', color: '5319e7', description: 'Let the factory build it' }

  it('creates a label, and leaves one that exists alone', async () => {
    const created = serve(201)
    await created.api.ensureLabel('o/r', 't', label)
    expect(created.calls[0].url).toBe('https://api.github.com/repos/o/r/labels')
    expect(created.calls[0].body).toEqual(label)

    await expect(serve(422).api.ensureLabel('o/r', 't', label)).resolves.toBeUndefined()
    await expect(serve(500).api.ensureLabel('o/r', 't', label)).rejects.toThrow(
      'GitHub answered 500 creating the factory label on o/r',
    )
  })

  it('creates a milestone and returns its number', async () => {
    const { api, calls } = serve(201, { number: 4 })
    expect(await api.createMilestone('o/r', 't', { title: 'Plan', description: 'd' })).toBe(4)
    expect(calls[0].url).toBe('https://api.github.com/repos/o/r/milestones')
    await expect(
      serve(404).api.createMilestone('o/r', 't', { title: 'p', description: '' }),
    ).rejects.toThrow('GitHub answered 404 creating a milestone on o/r')
  })

  it('adds labels to an issue, which is what starts the factory on it', async () => {
    const { api, calls } = serve(200, [])
    await api.addLabels('o/r', 't', 9, ['factory'])
    expect(calls[0]).toMatchObject({
      url: 'https://api.github.com/repos/o/r/issues/9/labels',
      method: 'POST',
      body: { labels: ['factory'] },
    })
    await expect(serve(404).api.addLabels('o/r', 't', 9, ['factory'])).rejects.toThrow(
      'GitHub answered 404 labelling o/r#9',
    )
  })
})

describe('taking a label off an issue', () => {
  it('deletes the label, encoded, and takes a label the issue lacks as done', async () => {
    const { api, calls } = serve(200, [])
    await api.removeLabel('o/r', 't', 9, 'priority:2')
    expect(calls[0]).toMatchObject({
      url: 'https://api.github.com/repos/o/r/issues/9/labels/priority%3A2',
      method: 'DELETE',
      auth: 'Bearer t',
    })
    await expect(serve(404).api.removeLabel('o/r', 't', 9, 'priority:2')).resolves.toBeUndefined()
    await expect(serve(403).api.removeLabel('o/r', 't', 9, 'priority:2')).rejects.toThrow(
      'GitHub answered 403 removing priority:2 from o/r#9',
    )
  })
})

describe('rewriting the body of an issue', () => {
  it('patches the issue with the new body, with the repository token', async () => {
    const { api, calls } = serve(200, { number: 9 })

    await api.updateIssueBody('o/r', 'tok', 9, 'Body\n\n## Scope decision')

    expect(calls[0]).toEqual({
      url: 'https://api.github.com/repos/o/r/issues/9',
      method: 'PATCH',
      auth: 'Bearer tok',
      body: { body: 'Body\n\n## Scope decision' },
    })
  })

  it('says what GitHub answered when it refuses', async () => {
    const { api } = serve(410, { message: 'gone' })
    await expect(api.updateIssueBody('o/r', 't', 9, 'b')).rejects.toThrow(
      /GitHub answered 410 updating the body of o\/r#9: .*gone/,
    )
  })
})

describe('reopening an issue', () => {
  it('patches its state to open, with the repository token', async () => {
    const { api, calls } = serve(200, { number: 9 })

    await api.reopenIssue('o/r', 'tok', 9)

    expect(calls[0]).toEqual({
      url: 'https://api.github.com/repos/o/r/issues/9',
      method: 'PATCH',
      auth: 'Bearer tok',
      body: { state: 'open' },
    })
  })

  it('says what GitHub answered when it refuses', async () => {
    const { api } = serve(404, { message: 'Not Found' })
    await expect(api.reopenIssue('o/r', 't', 9)).rejects.toThrow(
      /GitHub answered 404 reopening o\/r#9/,
    )
  })
})

describe('opening an issue as the App', () => {
  it('asks for a token of the repository it opens the issue on, and uses it', async () => {
    const { api, calls } = serve(201, { number: 9, html_url: 'https://github.com/o/r/issues/9' })
    const asked: string[] = []
    const github = {
      installationToken: async (repo: string) => {
        asked.push(repo)
        return { token: `tok-${repo}`, expiresAt: new Date() }
      },
    }

    const created = await issueOpener(github, api)('o/r', {
      title: 'T',
      body: 'B',
      labels: ['factory'],
    })

    expect(created).toEqual({ number: 9, url: 'https://github.com/o/r/issues/9' })
    expect(asked).toEqual(['o/r'])
    expect(calls[0]).toMatchObject({ auth: 'Bearer tok-o/r', body: { labels: ['factory'] } })
  })
})

describe('a write refused for the rate limit', () => {
  it('is thrown as RateLimited', async () => {
    const spent: FetchLike = async () =>
      new Response('{"message":"API rate limit exceeded for installation ID 1."}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1795000000' },
      })
    await expect(
      createIssuesApi(spent).createIssue('o/r', 't', { title: 'x', body: '' }),
    ).rejects.toBeInstanceOf(RateLimited)
  })
})

describe('editing a release check comment', () => {
  it('patches only the existing comment and propagates a refusal', async () => {
    const { api, calls } = serve(200)
    await api.updateIssueComment('o/r', 'tok', 9, '123', 'Updated')
    expect(calls).toEqual([
      {
        url: 'https://api.github.com/repos/o/r/issues/comments/123',
        method: 'PATCH',
        auth: 'Bearer tok',
        body: { body: 'Updated' },
      },
    ])
    await expect(
      serve(403).api.updateIssueComment('o/r', 'tok', 9, '123', 'Updated'),
    ).rejects.toThrow('403')
  })
})
