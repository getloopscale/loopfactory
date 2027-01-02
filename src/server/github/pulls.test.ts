import { describe, expect, it } from 'vitest'

import {
  AutoMergeRefused,
  autoMergeOrMergeable,
  createGithubApi,
  pullRequestMismatch,
  titleToRestore,
} from './pulls'
import { classify } from '../factory/watch'
import { RateLimited } from './rate-limit'

const noWait = async () => {}

type Call = { method: string; url: string; body?: unknown; auth?: string }

function fakeFetch(answers: Record<string, { status: number; body?: unknown }>) {
  const calls: Call[] = []
  const fetch = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    const path = url.replace('https://api.github.com/repos/o/r', '') || '/'
    calls.push({
      method,
      url: path,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: (init.headers as Record<string, string>).authorization,
    })
    const answer = answers[`${method} ${path.split('?')[0]}`] ?? { status: 404 }
    // A 204 has no body, and the Response constructor refuses one.
    return new Response(answer.status === 204 ? null : JSON.stringify(answer.body ?? {}), {
      status: answer.status,
    })
  }
  return { fetch, calls }
}

describe('collaboratorPermission', () => {
  it('requests repository collaborator permission with the installation token', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /collaborators/a%2Fb/permission': { status: 200, body: { permission: 'write' } },
    })
    expect(await createGithubApi(fetch).collaboratorPermission('o/r', 'tok', 'a/b')).toBe('write')
    expect(calls).toEqual([
      { method: 'GET', url: '/collaborators/a%2Fb/permission', auth: 'Bearer tok' },
    ])
  })

  it('grants nothing for missing users or missing permissions and surfaces failed reads', async () => {
    const { fetch } = fakeFetch({
      'GET /collaborators/unknown/permission': { status: 200, body: { role_name: 'admin' } },
      'GET /collaborators/error/permission': { status: 502 },
    })
    const api = createGithubApi(fetch, noWait)
    expect(await api.collaboratorPermission('o/r', 'tok', 'missing')).toBe('none')
    expect(await api.collaboratorPermission('o/r', 'tok', 'unknown')).toBe('unknown')
    await expect(api.collaboratorPermission('o/r', 'tok', 'error')).rejects.toThrow('502')
  })
})

describe('createCheckRun', () => {
  it('reports a completed check on the SHA with the conclusion', async () => {
    const { fetch, calls } = fakeFetch({ 'POST /check-runs': { status: 201 } })

    await createGithubApi(fetch).createCheckRun('o/r', 'tok', {
      name: 'loopfactory/verify',
      headSha: 'abc',
      conclusion: 'failure',
      title: 't',
      summary: 's',
    })

    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: '/check-runs',
      auth: 'Bearer tok',
      body: {
        name: 'loopfactory/verify',
        head_sha: 'abc',
        status: 'completed',
        conclusion: 'failure',
      },
    })
  })

  it('throws with the status when GitHub refuses', async () => {
    const { fetch } = fakeFetch({ 'POST /check-runs': { status: 403, body: { message: 'nope' } } })
    await expect(
      createGithubApi(fetch).createCheckRun('o/r', 't', {
        name: 'n',
        headSha: 'a',
        conclusion: 'success',
        title: 't',
        summary: 's',
      }),
    ).rejects.toThrow(/403.*nope/)
  })
})

describe('a 5xx from GitHub', () => {
  const check = {
    name: 'n',
    headSha: 'a',
    conclusion: 'success' as const,
    title: 't',
    summary: 's',
  }
  const sequence = (statuses: number[]) => {
    let calls = 0
    const fetch = async () =>
      new Response('{"message":"Server Error"}', {
        status: statuses[Math.min(calls++, statuses.length - 1)],
      })
    return { fetch, count: () => calls }
  }
  it('asks a read again and returns what the second answer says', async () => {
    let calls = 0
    const fetch = async () => {
      calls += 1
      return calls === 1
        ? new Response('{"message":"Bad Gateway"}', { status: 502 })
        : new Response(JSON.stringify({ default_branch: 'trunk' }), { status: 200 })
    }
    const settings = await createGithubApi(fetch, noWait).repositorySettings('o/r', 't')
    expect(calls).toBe(2)
    expect(JSON.stringify(settings)).toContain('trunk')
  })

  it('asks a read again after the network dropped it', async () => {
    let calls = 0
    const fetch = async () => {
      calls += 1
      if (calls === 1) throw new TypeError('fetch failed')
      return new Response(JSON.stringify({ default_branch: 'trunk' }), { status: 200 })
    }
    const settings = await createGithubApi(fetch, noWait).repositorySettings('o/r', 't')
    expect(calls).toBe(2)
    expect(JSON.stringify(settings)).toContain('trunk')
  })

  it('gives up on a read that keeps failing after 3 tries and says GitHub answered 502', async () => {
    const { fetch, count } = sequence([502])
    await expect(createGithubApi(fetch, noWait).commitChecks('o/r', 't', 'abc')).rejects.toThrow(
      /GitHub answered 502/,
    )
    expect(count()).toBe(3)
  })

  it('never asks a write again after the network dropped it', async () => {
    let calls = 0
    const down = async (): Promise<Response> => {
      calls += 1
      throw new TypeError('fetch failed')
    }
    await expect(createGithubApi(down, noWait).createCheckRun('o/r', 't', check)).rejects.toThrow(
      'fetch failed',
    )
    expect(calls).toBe(1)
  })

  it('never asks a write again', async () => {
    const { fetch, count } = sequence([502, 201])
    await expect(createGithubApi(fetch, noWait).createCheckRun('o/r', 't', check)).rejects.toThrow(
      /GitHub answered 502 creating the check run/,
    )
    expect(count()).toBe(1)
  })

  it('does not ask a 4xx again', async () => {
    const { fetch, count } = sequence([403])
    await expect(createGithubApi(fetch, noWait).commitChecks('o/r', 't', 'abc')).rejects.toThrow(
      /GitHub answered 403/,
    )
    expect(count()).toBe(1)
  })
})

describe('openPullRequest', () => {
  const pull = { head: 'factory/1', title: 'T', body: 'B' }

  it('opens against the default branch', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': { status: 200, body: [] },
      'GET /': { status: 200, body: { default_branch: 'trunk' } },
      'POST /pulls': {
        status: 201,
        body: { number: 5, html_url: 'https://github.com/o/r/pull/5' },
      },
    })

    const result = await createGithubApi(fetch).openPullRequest('o/r', 'tok', pull)

    expect(result).toEqual({
      number: 5,
      url: 'https://github.com/o/r/pull/5',
      baseRef: 'trunk',
      headRepo: 'o/r',
    })
    expect(calls.at(-1)?.body).toEqual({
      head: 'factory/1',
      base: 'trunk',
      title: 'T',
      body: 'B',
      draft: false,
    })
    expect(calls[0].url).toContain('head=o:factory%2F1')
    expect(calls[0].url).not.toContain('base=')
  })

  it('looks the open one up by the base it was given, and never answers one into another base', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [
          {
            number: 3,
            html_url: 'u3',
            base: { ref: 'main' },
            head: { repo: { full_name: 'o/r' } },
          },
          {
            number: 4,
            html_url: 'u4',
            base: { ref: 'workspace' },
            head: { repo: { full_name: 'o/r' } },
          },
        ],
      },
    })

    const result = await createGithubApi(fetch).openPullRequest('o/r', 'tok', {
      ...pull,
      base: 'workspace',
    })

    expect(calls[0].url).toContain('base=workspace')
    expect(result).toMatchObject({ number: 4, baseRef: 'workspace', headRepo: 'o/r' })
  })

  it('opens one into the base it was given when the only open one goes elsewhere', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [{ number: 3, html_url: 'u3', base: { ref: 'main' } }],
      },
      'POST /pulls': { status: 201, body: { number: 8, html_url: 'u8' } },
    })

    const result = await createGithubApi(fetch).openPullRequest('o/r', 'tok', {
      ...pull,
      base: 'workspace',
    })

    expect(result).toEqual({ number: 8, url: 'u8', baseRef: 'workspace', headRepo: 'o/r' })
    expect((calls.at(-1)?.body as { base: string }).base).toBe('workspace')
  })

  it('opens against the branch it was given, without asking GitHub for the default', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': { status: 200, body: [] },
      'POST /pulls': {
        status: 201,
        body: { number: 7, html_url: 'https://github.com/o/r/pull/7' },
      },
    })

    await createGithubApi(fetch).openPullRequest('o/r', 'tok', { ...pull, base: 'develop' })

    expect((calls.at(-1)?.body as { base: string }).base).toBe('develop')
    expect(calls.map((c) => `${c.method} ${c.url}`).some((c) => c.endsWith('/repos/o/r'))).toBe(
      false,
    )
  })

  it('opens a draft when asked to', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': { status: 200, body: [] },
      'GET /': { status: 200, body: { default_branch: 'main' } },
      'POST /pulls': {
        status: 201,
        body: { number: 6, html_url: 'https://github.com/o/r/pull/6' },
      },
    })

    await createGithubApi(fetch).openPullRequest('o/r', 'tok', { ...pull, draft: true })

    expect((calls.at(-1)?.body as { draft: boolean }).draft).toBe(true)
  })

  it('returns the pull request that is already open instead of opening another', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [{ number: 3, html_url: 'https://github.com/o/r/pull/3' }],
      },
    })

    const result = await createGithubApi(fetch).openPullRequest('o/r', 'tok', pull)

    expect(result.number).toBe(3)
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('says whether the pull request that is already open is a draft, and its title', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [
          {
            number: 3,
            html_url: 'https://github.com/o/r/pull/3',
            draft: true,
            title: '[needs a person] T',
            base: { ref: 'main' },
            head: { repo: { full_name: 'o/r' } },
          },
        ],
      },
    })

    const result = await createGithubApi(fetch).openPullRequest('o/r', 'tok', pull)

    expect(result).toEqual({
      number: 3,
      url: 'https://github.com/o/r/pull/3',
      draft: true,
      title: '[needs a person] T',
      baseRef: 'main',
      headRepo: 'o/r',
    })
  })
})

describe('titleToRestore', () => {
  it('is nothing for a pull request that is not a draft', () => {
    expect(titleToRestore({ draft: false, title: '[needs a person] T' }, 'T')).toBeUndefined()
    expect(titleToRestore({}, 'T')).toBeUndefined()
  })

  it('is the title of a draft without the handoff prefix', () => {
    expect(titleToRestore({ draft: true, title: '[needs a person] Fix it' }, 'T')).toBe('Fix it')
  })

  it('keeps a title a person already rewrote, and only strips the prefix at the start', () => {
    expect(titleToRestore({ draft: true, title: 'Mine' }, 'T')).toBe('Mine')
    expect(titleToRestore({ draft: true, title: 'A [needs a person] B' }, 'T')).toBe(
      'A [needs a person] B',
    )
  })

  it('falls back to the title of the run when the draft came without one', () => {
    expect(titleToRestore({ draft: true }, 'T')).toBe('T')
    expect(titleToRestore({ draft: true }, '')).toBe('')
  })
})

describe('markReadyForReview', () => {
  it('takes the pull request out of draft and sets its title, in one GraphQL call', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { data: { markPullRequestReadyForReview: { pullRequest: { number: 12 } } } },
      },
    })

    await createGithubApi(fetch).markReadyForReview('o/r', 'tok', 12, 'Fix it')

    const graphql = calls.filter((c) => c.url.includes('graphql'))
    expect(graphql).toHaveLength(1)
    expect(graphql[0].auth).toBe('Bearer tok')
    expect((graphql[0].body as { variables: object }).variables).toEqual({
      id: 'PR_12',
      title: 'Fix it',
    })
    const query = (graphql[0].body as { query: string }).query
    expect(query).toContain('markPullRequestReadyForReview(input: { pullRequestId: $id })')
    expect(query).toContain('updatePullRequest(input: { pullRequestId: $id, title: $title })')
  })

  it('throws with what GitHub said when it will not', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { errors: [{ message: 'Resource not accessible by integration' }] },
      },
    })

    await expect(createGithubApi(fetch).markReadyForReview('o/r', 't', 12, 'T')).rejects.toThrow(
      /o\/r#12 ready for review: Resource not accessible by integration/,
    )
  })
})

describe('pullRequestInMergeQueue', () => {
  it('asks GraphQL whether the pull request is in the merge queue', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { data: { node: { isInMergeQueue: true } } },
      },
    })

    expect(await createGithubApi(fetch).pullRequestInMergeQueue('o/r', 'tok', 12)).toBe(true)

    const graphql = calls.find((c) => c.url.includes('graphql'))!
    expect(graphql.auth).toBe('Bearer tok')
    expect((graphql.body as { variables: object }).variables).toEqual({ id: 'PR_12' })
    expect((graphql.body as { query: string }).query).toContain('isInMergeQueue')
  })

  it('answers false for a pull request out of the queue', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { data: { node: { isInMergeQueue: false } } },
      },
    })

    expect(await createGithubApi(fetch).pullRequestInMergeQueue('o/r', 'tok', 12)).toBe(false)
  })

  it('throws when GitHub does not say', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { errors: [{ message: 'Resource not accessible by integration' }] },
      },
    })

    await expect(createGithubApi(fetch).pullRequestInMergeQueue('o/r', 't', 12)).rejects.toThrow(
      /o\/r#12 is in the merge queue: Resource not accessible by integration/,
    )
  })
})

describe('reopenPullRequest', () => {
  it('sets the pull request open and throws when GitHub refuses', async () => {
    const ok = fakeFetch({ 'PATCH /pulls/12': { status: 200 } })
    await createGithubApi(ok.fetch).reopenPullRequest('o/r', 'tok', 12)
    expect(ok.calls[0].body).toEqual({ state: 'open' })

    const refused = fakeFetch({ 'PATCH /pulls/12': { status: 422 } })
    await expect(
      createGithubApi(refused.fetch).reopenPullRequest('o/r', 'tok', 12),
    ).rejects.toThrow(/reopening o\/r#12/)
  })
})

describe('closePullRequest', () => {
  it('sets the pull request closed and throws when GitHub refuses', async () => {
    const ok = fakeFetch({ 'PATCH /pulls/12': { status: 200 } })
    await createGithubApi(ok.fetch).closePullRequest('o/r', 'tok', 12)
    expect(ok.calls[0]).toMatchObject({ method: 'PATCH', body: { state: 'closed' } })

    const refused = fakeFetch({ 'PATCH /pulls/12': { status: 422 } })
    await expect(createGithubApi(refused.fetch).closePullRequest('o/r', 'tok', 12)).rejects.toThrow(
      /closing o\/r#12/,
    )
  })
})

describe('commentOnIssue', () => {
  it('posts the comment on the issue and throws when GitHub refuses', async () => {
    const ok = fakeFetch({ 'POST /issues/7/comments': { status: 201 } })
    await createGithubApi(ok.fetch).commentOnIssue('o/r', 'tok', 7, 'hello')
    expect(ok.calls[0]).toMatchObject({
      method: 'POST',
      url: '/issues/7/comments',
      body: { body: 'hello' },
    })

    const refused = fakeFetch({ 'POST /issues/7/comments': { status: 403 } })
    await expect(
      createGithubApi(refused.fetch).commentOnIssue('o/r', 'tok', 7, 'x'),
    ).rejects.toThrow(/403/)
  })
})

describe('closeIssue', () => {
  it('closes the issue as completed and throws when GitHub refuses', async () => {
    const ok = fakeFetch({ 'PATCH /issues/7': { status: 200 } })
    await createGithubApi(ok.fetch).closeIssue('o/r', 'tok', 7)
    expect(ok.calls[0]).toMatchObject({
      method: 'PATCH',
      url: '/issues/7',
      body: { state: 'closed', state_reason: 'completed' },
    })

    const refused = fakeFetch({ 'PATCH /issues/7': { status: 410 } })
    await expect(createGithubApi(refused.fetch).closeIssue('o/r', 'tok', 7)).rejects.toThrow(/410/)
  })
})

describe('releases', () => {
  const release = {
    tag: 'pre/7-abcdef1',
    sha: 'abcdef1234',
    name: 'N',
    body: 'B',
    prerelease: true,
  }

  it('creates a pre-release on the commit, marked as one and not as the latest', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /releases': {
        status: 201,
        body: {
          id: 4,
          tag_name: 'pre/7-abcdef1',
          html_url: 'https://github.com/o/r/releases/tag/pre%2F7-abcdef1',
        },
      },
    })

    const made = await createGithubApi(fetch).createRelease('o/r', 'tok', release)

    expect(made).toEqual({
      id: 4,
      tag: 'pre/7-abcdef1',
      url: 'https://github.com/o/r/releases/tag/pre%2F7-abcdef1',
    })
    expect(calls[0].body).toMatchObject({
      tag_name: 'pre/7-abcdef1',
      target_commitish: 'abcdef1234',
      prerelease: true,
      draft: false,
      make_latest: 'false',
    })
  })

  it('makes a full release the latest one', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /releases': { status: 201, body: { id: 5, tag_name: 'v0.1.0', html_url: 'u' } },
    })
    await createGithubApi(fetch).createRelease('o/r', 't', {
      ...release,
      tag: 'v0.1.0',
      prerelease: false,
    })
    expect(calls[0].body).toMatchObject({ prerelease: false, make_latest: 'true' })
  })

  it('returns the release a tag already has instead of failing, so delivering twice delivers once', async () => {
    const { fetch } = fakeFetch({
      'POST /releases': { status: 422, body: { message: 'already_exists' } },
      'GET /releases/tags/pre%2F7-abcdef1': {
        status: 200,
        body: {
          id: 4,
          tag_name: 'pre/7-abcdef1',
          html_url: 'https://github.com/o/r/releases/tag/pre%2F7-abcdef1',
        },
      },
    })
    expect(await createGithubApi(fetch).createRelease('o/r', 't', release)).toMatchObject({ id: 4 })
  })

  it('throws when GitHub refuses for another reason', async () => {
    const { fetch } = fakeFetch({ 'POST /releases': { status: 403, body: { message: 'nope' } } })
    await expect(createGithubApi(fetch).createRelease('o/r', 't', release)).rejects.toThrow(/403/)
  })

  it('lists the tags that start with v, by name', async () => {
    const some = fakeFetch({
      'GET /git/matching-refs/tags/v': {
        status: 200,
        body: [{ ref: 'refs/tags/v1.2.0' }, { ref: 'refs/tags/vendor-drop' }],
      },
    })
    expect(await createGithubApi(some.fetch).versionTags('o/r', 't')).toEqual([
      'v1.2.0',
      'vendor-drop',
    ])
    expect(some.calls[0].url).toBe('/git/matching-refs/tags/v?per_page=100&page=1')
  })

  it('reads the tags of every page', async () => {
    const tag = (n: number) => ({ ref: `refs/tags/v0.${n}.0` })
    const fetch = async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'))
      const body = page === 1 ? Array.from({ length: 100 }, (_, i) => tag(i)) : [tag(100)]
      return new Response(JSON.stringify(body), { status: 200 })
    }
    const tags = await createGithubApi(fetch).versionTags('o/r', 't')
    expect(tags).toHaveLength(101)
    expect(tags.at(-1)).toBe('v0.100.0')
  })

  it('reads the tags once when GitHub answers every page with the whole list', async () => {
    const all = Array.from({ length: 124 }, (_, i) => ({ ref: `refs/tags/v0.${i}.0` }))
    const seen: string[] = []
    const fetch = async (url: string) => {
      seen.push(url)
      return new Response(JSON.stringify(all), { status: 200 })
    }
    expect(await createGithubApi(fetch).versionTags('o/r', 't')).toHaveLength(124)
    expect(seen).toHaveLength(2)
  })

  it('refuses to answer when the tags run past what it reads', async () => {
    let n = 0
    const fetch = async () =>
      new Response(
        JSON.stringify(Array.from({ length: 100 }, () => ({ ref: `refs/tags/v${n++}` }))),
        { status: 200 },
      )
    await expect(createGithubApi(fetch).versionTags('o/r', 't')).rejects.toThrow(
      /more than 2000 entries, not all of them read/,
    )
  })

  it('throws when GitHub will not list the tags', async () => {
    const { fetch } = fakeFetch({ 'GET /git/matching-refs/tags/v': { status: 403 } })
    await expect(createGithubApi(fetch).versionTags('o/r', 't')).rejects.toThrow(/403/)
  })
})

describe('what changed between two branches, and the files of a branch', () => {
  /**
   * A compare that answers as GitHub does: every file it lists is on the first page, whatever `per_page` says, and
   * a later page has none (measured on nodejs/node v20.0.0...v20.1.0 on 2026-11-29: 300 files on page 1, 0 on page 2).
   */
  function compare(
    files: { filename: string; status?: string; previous_filename?: string; patch?: string }[],
  ) {
    const urls: string[] = []
    const fetch = async (url: string) => {
      urls.push(url.replace('https://api.github.com/repos/o/r', ''))
      const page = Number(new URL(url).searchParams.get('page'))
      return new Response(JSON.stringify({ files: page === 1 ? files : [] }), { status: 200 })
    }
    return { fetch, urls }
  }
  const added = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ filename: `f${i}`, status: 'added' }))

  it('lists every file the head changed since the base, in one request, with its status and the old name of a rename', async () => {
    const { fetch, urls } = compare([
      { filename: 'apps/loopbot/a.ts', status: 'modified' },
      { filename: 'b.md', status: 'renamed', previous_filename: 'old/b.md' },
      { filename: '.changeset/brave-fox.md', status: 'added' },
    ])

    expect(await createGithubApi(fetch).changedFiles('o/r', 't', 'main', 'develop')).toEqual([
      { path: 'apps/loopbot/a.ts', status: 'modified' },
      { path: 'b.md', status: 'renamed', previousPath: 'old/b.md' },
      { path: '.changeset/brave-fox.md', status: 'added' },
    ])
    expect(urls).toEqual(['/compare/main...develop?per_page=100&page=1'])
  })

  it('lists every file of a comparison one file short of what GitHub lists', async () => {
    const { fetch } = compare(added(299))
    expect(await createGithubApi(fetch).changedFiles('o/r', 't', 'main', 'develop')).toHaveLength(
      299,
    )
  })

  it('refuses a comparison whose first page is full, since GitHub lists the files only there (#821)', async () => {
    const { fetch } = compare(added(300))
    await expect(
      createGithubApi(fetch).changedFiles('o/r', 't', 'main', 'develop'),
    ).rejects.toThrow(/main\.\.\.develop on o\/r changes 300 files or more/)
  })

  it('throws when GitHub will not compare the branches', async () => {
    const { fetch } = fakeFetch({ 'GET /compare/main...develop': { status: 404 } })
    await expect(
      createGithubApi(fetch).changedFiles('o/r', 't', 'main', 'develop'),
    ).rejects.toThrow(/404 comparing main with develop/)
  })

  it('reads what a commit changes since another, with each patch GitHub shows and none for a binary file (#2041)', async () => {
    const { fetch, urls } = compare([
      { filename: 'a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
      { filename: 'logo.png', status: 'added' },
      { filename: 'b.md', status: 'renamed', previous_filename: 'old/b.md', patch: '' },
    ])

    expect(await createGithubApi(fetch).comparedChange('o/r', 't', 'aaa', 'bbb')).toEqual({
      files: [
        { path: 'a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
        { path: 'logo.png', status: 'added' },
        { path: 'b.md', status: 'renamed', previousPath: 'old/b.md', patch: '' },
      ],
      truncated: false,
    })
    expect(urls).toEqual(['/compare/aaa...bbb?per_page=100&page=1'])
  })

  it('says a comparison at the most files GitHub lists is truncated, never whole', async () => {
    const { fetch } = compare(added(300))
    const change = await createGithubApi(fetch).comparedChange('o/r', 't', 'aaa', 'bbb')
    expect(change.truncated).toBe(true)
    expect(change.files).toHaveLength(300)
  })

  it('throws when GitHub will not compare the commits', async () => {
    const { fetch } = fakeFetch({ 'GET /compare/aaa...bbb': { status: 404 } })
    await expect(createGithubApi(fetch).comparedChange('o/r', 't', 'aaa', 'bbb')).rejects.toThrow(
      /404 comparing aaa with bbb/,
    )
  })

  function filePages(pages: Record<string, unknown>[][]) {
    const urls: string[] = []
    const fetch = async (url: string) => {
      urls.push(url.replace('https://api.github.com/repos/o/r', ''))
      const page = Number(new URL(url).searchParams.get('page'))
      return new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200 })
    }
    return { fetch, urls }
  }
  const listed = (i: number) => ({ filename: `f${i}`, status: 'added', additions: 1, deletions: 0 })

  it('lists the files of a pull request with their patches, and leaves the patch out of a file that has none', async () => {
    const { fetch, urls } = filePages([
      [
        {
          filename: 'a.ts',
          status: 'modified',
          additions: 2,
          deletions: 1,
          patch: '@@ -1 +1,2 @@',
        },
        {
          filename: 'b.png',
          status: 'renamed',
          previous_filename: 'c.png',
          additions: 0,
          deletions: 0,
        },
      ],
    ])

    expect(await createGithubApi(fetch).pullRequestFiles('o/r', 't', 12)).toEqual({
      files: [
        { path: 'a.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@' },
        { path: 'b.png', status: 'renamed', previousPath: 'c.png', additions: 0, deletions: 0 },
      ],
      truncated: false,
    })
    expect(urls).toEqual(['/pulls/12/files?per_page=100&page=1'])
  })

  it('reads a second page after a full one', async () => {
    const full = Array.from({ length: 100 }, (_, i) => listed(i))
    const { fetch, urls } = filePages([full, [listed(100)]])

    const answer = await createGithubApi(fetch).pullRequestFiles('o/r', 't', 12)

    expect(answer.files).toHaveLength(101)
    expect(answer.truncated).toBe(false)
    expect(urls).toHaveLength(2)
  })

  it('says a pull request with more files than it reads was cut short', async () => {
    const full = Array.from({ length: 100 }, (_, i) => listed(i))
    const { fetch } = filePages([full, full, full, [listed(300)]])

    const answer = await createGithubApi(fetch).pullRequestFiles('o/r', 't', 12)

    expect(answer.files).toHaveLength(300)
    expect(answer.truncated).toBe(true)
  })

  it('throws when GitHub will not list the files of the pull request', async () => {
    const { fetch } = fakeFetch({ 'GET /pulls/12/files': { status: 404 } })
    await expect(createGithubApi(fetch).pullRequestFiles('o/r', 't', 12)).rejects.toThrow(
      /404 listing the files of o\/r#12/,
    )
  })

  it('lists the files of a branch, without directories', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /git/trees/develop': {
        status: 200,
        body: {
          truncated: false,
          tree: [
            { path: 'package.json', type: 'blob' },
            { path: 'apps', type: 'tree' },
            { path: 'apps/loopbot/package.json', type: 'blob', mode: '120000', size: 8 },
          ],
        },
      },
    })
    const modes: string[] = []
    expect(
      await createGithubApi(fetch).filePaths('o/r', 't', 'develop', (_, mode) => modes.push(mode)),
    ).toEqual(['package.json', 'apps/loopbot/package.json'])
    expect(modes).toContain('120000')
    expect(calls[0].url).toBe('/git/trees/develop?recursive=1')
  })

  it('refuses a listing GitHub cut short, which would leave packages out', async () => {
    const { fetch } = fakeFetch({
      'GET /git/trees/develop': { status: 200, body: { truncated: true, tree: [] } },
    })
    await expect(createGithubApi(fetch).filePaths('o/r', 't', 'develop')).rejects.toThrow(
      /truncated/,
    )
  })

  it('reads a file at a branch, raw, and nothing when it is not there', async () => {
    const urls: string[] = []
    const accepts: string[] = []
    const fetch = async (url: string, init: RequestInit = {}) => {
      urls.push(url.replace('https://api.github.com/repos/o/r', ''))
      accepts.push((init.headers as Record<string, string>).accept)
      return url.includes('missing')
        ? new Response('{}', { status: 404 })
        : new Response('{"name":"loopbot"}', { status: 200 })
    }
    const api = createGithubApi(fetch)

    expect(await api.readFile('o/r', 't', 'apps/the claw/package.json', 'develop')).toBe(
      '{"name":"loopbot"}',
    )
    expect(await api.readFile('o/r', 't', 'missing.json', 'develop')).toBeUndefined()
    expect(urls[0]).toBe('/contents/apps/the%20claw/package.json?ref=develop')
    expect(accepts[0]).toBe('application/vnd.github.raw+json')
  })

  it('throws when GitHub will not give the file', async () => {
    const { fetch } = fakeFetch({ 'GET /contents/package.json': { status: 403 } })
    await expect(
      createGithubApi(fetch).readFile('o/r', 't', 'package.json', 'develop'),
    ).rejects.toThrow(/403 reading package.json at develop/)
  })
})

describe('pull request state and merge', () => {
  it('finds the pull request opened from a branch, whatever its state', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [
          {
            number: 9,
            html_url: 'u',
            head: { sha: 'abc', repo: { full_name: 'o/r' } },
            base: { ref: 'workspace' },
            draft: false,
            state: 'open',
            merged_at: null,
          },
        ],
      },
    })
    expect(await createGithubApi(fetch).findPullRequest('o/r', 't', 'factory/7')).toEqual({
      number: 9,
      url: 'u',
      headSha: 'abc',
      draft: false,
      state: 'open',
      merged: false,
      mergedAt: undefined,
      baseRef: 'workspace',
      headRepo: 'o/r',
    })
    expect(calls[0].url).toContain('state=all')
    expect(calls[0].url).not.toContain('base=')
    const none = fakeFetch({ 'GET /pulls': { status: 200, body: [] } })
    expect(
      await createGithubApi(none.fetch).findPullRequest('o/r', 't', 'factory/7'),
    ).toBeUndefined()
  })

  it('finds the one into the base it was given among pull requests of the same head', async () => {
    const listed = (number: number, base: string, repo: { full_name: string } | null) => ({
      number,
      html_url: `u${number}`,
      head: { sha: `s${number}`, repo },
      base: { ref: base },
      draft: false,
      state: 'closed',
      merged_at: '2026-11-20T10:00:00Z',
    })
    const { fetch, calls } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [listed(4, 'workspace', { full_name: 'o/r' }), listed(3, 'main', null)],
      },
    })
    const api = createGithubApi(fetch)

    expect(await api.findPullRequest('o/r', 't', 'changeset-release/main', 'main')).toMatchObject({
      number: 3,
      baseRef: 'main',
      headRepo: undefined,
      merged: true,
      state: 'closed',
    })
    expect(calls[0].url).toContain('state=all')
    expect(calls[0].url).toContain('base=main')
    expect(await api.findPullRequest('o/r', 't', 'changeset-release/main', 'develop')).toBe(
      undefined,
    )
  })

  it('pins the merge to the commit that was looked at', async () => {
    const { fetch, calls } = fakeFetch({
      'PUT /pulls/9/merge': { status: 200, body: { sha: 'merge1' } },
    })
    expect(
      await createGithubApi(fetch).mergePullRequest('o/r', 't', 9, 'abc', {
        method: 'squash',
        title: 'T',
      }),
    ).toEqual({
      sha: 'merge1',
    })
    expect(calls[0]).toMatchObject({ method: 'PUT', body: { sha: 'abc', merge_method: 'squash' } })
  })

  it('names the squash commit itself, so GitHub adds no Co-authored-by trailer to it', async () => {
    const { fetch, calls } = fakeFetch({
      'PUT /pulls/9/merge': { status: 200, body: { sha: 'merge1' } },
    })

    await createGithubApi(fetch).mergePullRequest('o/r', 't', 9, 'abc', {
      method: 'squash',
      title: 'Fix the parser (#4)',
    })

    expect(calls[0].body).toEqual({
      sha: 'abc',
      merge_method: 'squash',
      commit_title: 'Fix the parser (#4) (#9)',
      commit_message: '',
    })
  })

  it('leaves a merge commit message to GitHub, which adds no trailer to one', async () => {
    const { fetch, calls } = fakeFetch({
      'PUT /pulls/9/merge': { status: 200, body: { sha: 'merge1' } },
    })

    await createGithubApi(fetch).mergePullRequest('o/r', 't', 9, 'abc', { method: 'merge' })

    expect(calls[0].body).toEqual({ sha: 'abc', merge_method: 'merge' })
  })

  it('rebases when asked, so each commit keeps its author (#1611)', async () => {
    const { fetch, calls } = fakeFetch({
      'PUT /pulls/9/merge': { status: 200, body: { sha: 'merge1' } },
    })

    await createGithubApi(fetch).mergePullRequest('o/r', 't', 9, 'abc', { method: 'rebase' })

    expect(calls[0].body).toEqual({ sha: 'abc', merge_method: 'rebase' })
  })

  it('throws when GitHub refuses the merge, as it does when the head moved', async () => {
    const { fetch } = fakeFetch({
      'PUT /pulls/9/merge': { status: 409, body: { message: 'Head branch was modified' } },
    })
    await expect(
      createGithubApi(fetch).mergePullRequest('o/r', 't', 9, 'abc', {
        method: 'squash',
        title: 'T',
      }),
    ).rejects.toThrow(/409.*Head branch was modified/)
  })

  // Each answer in turn, the last one repeated: a merge that GitHub refuses for a moment, then takes.
  function answering(...answers: { status: number; body: unknown }[]) {
    let merges = 0
    const fetch = async () => {
      const answer = answers[Math.min(merges, answers.length - 1)]
      merges += 1
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }
    return { fetch, merges: () => merges }
  }
  const noWait = async () => {}

  it('merges on a second try when another merge moved the base branch a moment before', async () => {
    const github = answering(
      {
        status: 405,
        body: { message: 'Base branch was modified. Review and try the merge again.' },
      },
      { status: 200, body: { sha: 'merge1' } },
    )

    const merged = await createGithubApi(github.fetch, noWait).mergePullRequest(
      'o/r',
      't',
      9,
      'abc',
      { method: 'squash', title: 'T' },
    )

    expect(merged).toEqual({ sha: 'merge1' })
    expect(github.merges()).toBe(2)
  })

  it('gives up after a few tries and says what GitHub answered last', async () => {
    const github = answering({ status: 405, body: { message: 'Base branch was modified.' } })

    await expect(
      createGithubApi(github.fetch, noWait).mergePullRequest('o/r', 't', 9, 'abc', {
        method: 'squash',
        title: 'T',
      }),
    ).rejects.toThrow(/405.*Base branch was modified/)
    expect(github.merges()).toBe(4)
  })

  it.each([
    [502, { message: 'Bad Gateway' }, /GitHub answered 502 merging o\/r#9/],
    [500, { message: 'Server Error' }, /GitHub answered 500 merging o\/r#9/],
    [405, { message: 'Pull Request has merge conflicts' }, /405.*merge conflicts/],
    [409, { message: 'Head branch was modified' }, /409.*Head branch was modified/],
  ])('sends the merge once when GitHub answers %i', async (status, body, message) => {
    const github = answering({ status, body })

    await expect(
      createGithubApi(github.fetch, noWait).mergePullRequest('o/r', 't', 9, 'abc', {
        method: 'squash',
        title: 'T',
      }),
    ).rejects.toThrow(message)
    expect(github.merges()).toBe(1)
  })
})

describe('commitChecks', () => {
  const paged = (total: number, pageOf: (page: number) => unknown[], key: string) => {
    const seen: string[] = []
    const fetch = async (url: string) => {
      seen.push(url)
      const u = new URL(url)
      const page = Number(u.searchParams.get('page'))
      const body = u.pathname.endsWith('/check-runs')
        ? { total_count: total, check_runs: pageOf(page) }
        : { state: 'success', total_count: 0, statuses: [] }
      return new Response(JSON.stringify(body), { status: 200 })
    }
    return { fetch, seen, key }
  }
  const run = (name: string) => ({ name, status: 'completed', conclusion: 'success' })

  it('reads the check runs of every page, so a failure past the first is seen', async () => {
    const { fetch } = paged(
      101,
      (page) => (page === 1 ? Array.from({ length: 100 }, (_, i) => run(`c${i}`)) : [run('late')]),
      'runs',
    )
    const checks = await createGithubApi(fetch).commitChecks('o/r', 't', 'abc')
    expect(checks.checkRuns).toHaveLength(101)
    expect(checks.checkRuns.at(-1)?.name).toBe('late')
  })

  it('refuses to answer when a page comes back empty before the reported total', async () => {
    const { fetch } = paged(5, (page) => (page === 1 ? [run('a'), run('b')] : []), 'runs')
    await expect(createGithubApi(fetch, noWait).commitChecks('o/r', 't', 'abc')).rejects.toThrow(
      /2 of 5 reports/,
    )
  })

  it('refuses to answer when the statuses are fewer than the total says', async () => {
    const fetch = async (url: string) => {
      const checks = new URL(url).pathname.endsWith('/check-runs')
      const body = checks
        ? { total_count: 0, check_runs: [] }
        : { state: 'failure', total_count: 3, statuses: [] }
      return new Response(JSON.stringify(body), { status: 200 })
    }
    await expect(createGithubApi(fetch, noWait).commitChecks('o/r', 't', 'abc')).rejects.toThrow(
      /0 of 3 reports/,
    )
  })

  it('refuses to answer when the reports run past what it reads', async () => {
    const { fetch } = paged(1_000_000, () => [run('x')], 'runs')
    await expect(createGithubApi(fetch, noWait).commitChecks('o/r', 't', 'abc')).rejects.toThrow(
      /not all of them read/,
    )
  })

  it('reads the check runs and the combined state of the commit statuses', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /commits/abc/check-runs': {
        status: 200,
        body: { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'failure', id: 1 }] },
      },
      'GET /commits/abc/status': {
        status: 200,
        body: {
          state: 'pending',
          total_count: 1,
          statuses: [{ context: 'deploy', state: 'pending', id: 3 }],
        },
      },
    })
    expect(await createGithubApi(fetch).commitChecks('o/r', 't', 'abc')).toEqual({
      checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
      statuses: 'pending',
      statusContexts: [{ context: 'deploy', state: 'pending' }],
    })
    expect(calls[0].url).toContain('per_page=100')
  })

  describe('Dependabot update jobs', () => {
    const failed = (name: string, extra: object = {}) => ({
      name,
      status: 'completed',
      conclusion: 'failure',
      app: { slug: 'github-actions' },
      check_suite: { id: 7 },
      ...extra,
    })
    const ci = {
      name: 'CI',
      status: 'completed',
      conclusion: 'success',
      app: { slug: 'github-actions' },
      check_suite: { id: 8 },
    }
    const answers = (checkRuns: object[], path?: string) => ({
      'GET /commits/abc/check-runs': {
        status: 200,
        body: { total_count: checkRuns.length, check_runs: checkRuns },
      },
      'GET /commits/abc/status': { status: 200, body: { state: 'success', total_count: 0 } },
      'GET /actions/runs': { status: 200, body: { workflow_runs: path ? [{ path }] : [] } },
    })

    it('leaves out a failed Dependabot update and classifies the commit green', async () => {
      const { fetch } = fakeFetch(
        answers([failed('Dependabot'), ci], 'dynamic/dependabot/dependabot-updates'),
      )
      const checks = await createGithubApi(fetch).commitChecks('o/r', 't', 'abc')
      expect(checks.checkRuns.map((c) => c.name)).toEqual(['CI'])
      expect(classify(checks).state).toBe('green')
    })

    it('keeps a failed dynamic CodeQL run and classifies the commit red', async () => {
      const { fetch } = fakeFetch(
        answers([failed('CodeQL'), ci], 'dynamic/github-code-scanning/codeql'),
      )
      const checks = await createGithubApi(fetch).commitChecks('o/r', 't', 'abc')
      expect(checks.checkRuns.map((c) => c.name)).toEqual(['CodeQL', 'CI'])
      expect(classify(checks).state).toBe('red')
    })

    it('asks for no workflow run when every check passed or the failure is not Actions', async () => {
      const { fetch, calls } = fakeFetch(
        answers([
          ci,
          failed('ext', { app: { slug: 'other' } }),
          failed('none', { check_suite: null }),
        ]),
      )
      await createGithubApi(fetch).commitChecks('o/r', 't', 'abc')
      expect(calls.some((c) => c.url.includes('/actions/runs'))).toBe(false)
    })

    it('fails when the workflow run cannot be read', async () => {
      const { fetch } = fakeFetch({
        ...answers([failed('Dependabot')]),
        'GET /actions/runs': { status: 500 },
      })
      await expect(createGithubApi(fetch, noWait).commitChecks('o/r', 't', 'abc')).rejects.toThrow()
    })
  })

  it('says there are no statuses when there are none, because GitHub then answers pending', async () => {
    const { fetch } = fakeFetch({
      'GET /commits/abc/check-runs': { status: 200, body: { check_runs: [] } },
      'GET /commits/abc/status': { status: 200, body: { state: 'pending', total_count: 0 } },
    })
    expect(await createGithubApi(fetch).commitChecks('o/r', 't', 'abc')).toEqual({
      checkRuns: [],
      statuses: 'none',
      statusContexts: [],
    })
  })
})

describe('revertPullRequest', () => {
  const revert = { title: 'Revert: T (#7)', body: 'B' }

  it('asks GitHub to open a revert of the merged pull request, and only opens it', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_node_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: {
          data: {
            revertPullRequest: {
              revertPullRequest: { number: 41, url: 'https://github.com/o/r/pull/41' },
            },
          },
        },
      },
    })

    const made = await createGithubApi(fetch).revertPullRequest('o/r', 'tok', 12, revert)

    expect(made).toEqual({ number: 41, url: 'https://github.com/o/r/pull/41' })
    const graphql = calls.find((c) => c.url.includes('graphql'))!
    expect(graphql.auth).toBe('Bearer tok')
    expect((graphql.body as { variables: object }).variables).toEqual({
      id: 'PR_node_12',
      title: 'Revert: T (#7)',
      body: 'B',
    })
    expect(JSON.stringify(graphql.body)).toContain('revertPullRequest')
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('throws with what GitHub said when it will not open the revert', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'n' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { errors: [{ message: 'Pull request is not merged' }] },
      },
    })
    await expect(createGithubApi(fetch).revertPullRequest('o/r', 't', 12, revert)).rejects.toThrow(
      /would not open a revert of o\/r#12: Pull request is not merged/,
    )
  })
})

describe('the branches of a repository', () => {
  it('reads the default branch', async () => {
    const { fetch } = fakeFetch({ 'GET /': { status: 200, body: { default_branch: 'trunk' } } })
    expect(await createGithubApi(fetch).defaultBranch('o/r', 'tok')).toBe('trunk')
  })

  it('reads where a branch is, and says a missing one is missing instead of failing', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /git/ref/heads/release/1': { status: 200, body: { object: { sha: 'abc' } } },
      'GET /git/ref/heads/gone': { status: 404, body: { message: 'Not Found' } },
    })
    const api = createGithubApi(fetch)
    expect(await api.branchHead('o/r', 'tok', 'release/1')).toBe('abc')
    expect(await api.branchHead('o/r', 'tok', 'gone')).toBeUndefined()
    expect(calls[0].url).toContain('/git/ref/heads/release/1')
  })

  it('reads how far a branch is ahead of another, and when its head was committed', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /git/ref/heads/changeset-release/main': { status: 200, body: { object: { sha: 'v1' } } },
      'GET /compare/main...v1': { status: 200, body: { status: 'ahead', ahead_by: 1 } },
      'GET /commits/v1': {
        status: 200,
        body: { sha: 'v1', commit: { committer: { date: '2026-11-12T10:04:00Z' } } },
      },
    })

    const ahead = await createGithubApi(fetch).branchAhead(
      'o/r',
      'tok',
      'main',
      'changeset-release/main',
    )

    expect(ahead).toEqual({ sha: 'v1', aheadBy: 1, committedAt: new Date('2026-11-12T10:04:00Z') })
    expect(calls.map((c) => c.url)).toEqual([
      '/git/ref/heads/changeset-release/main',
      '/compare/main...v1',
      '/commits/v1',
    ])
  })

  it('says a branch that does not exist is not ahead of anything, without comparing', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /git/ref/heads/changeset-release/main': { status: 404, body: { message: 'Not Found' } },
    })

    expect(
      await createGithubApi(fetch).branchAhead('o/r', 'tok', 'main', 'changeset-release/main'),
    ).toBeUndefined()
    expect(calls).toHaveLength(1)
  })

  it('fails when the comparison or the commit cannot be read', async () => {
    const head = { status: 200, body: { object: { sha: 'v1' } } }
    const compare = { status: 200, body: { status: 'ahead', ahead_by: 1 } }
    const noCompare = fakeFetch({
      'GET /git/ref/heads/b': head,
      'GET /compare/main...v1': { status: 500, body: 'boom' },
    }).fetch
    const noCommit = fakeFetch({
      'GET /git/ref/heads/b': head,
      'GET /compare/main...v1': compare,
      'GET /commits/v1': { status: 500, body: 'boom' },
    }).fetch

    await expect(
      createGithubApi(noCompare, noWait).branchAhead('o/r', 't', 'main', 'b'),
    ).rejects.toThrow(/500/)
    await expect(
      createGithubApi(noCommit, noWait).branchAhead('o/r', 't', 'main', 'b'),
    ).rejects.toThrow(/500/)
  })

  it('fails on any other answer when reading a branch', async () => {
    const { fetch } = fakeFetch({ 'GET /git/ref/heads/x': { status: 500, body: 'boom' } })
    await expect(createGithubApi(fetch, noWait).branchHead('o/r', 'tok', 'x')).rejects.toThrow(
      /500/,
    )
  })

  it('creates a branch at a commit', async () => {
    const { fetch, calls } = fakeFetch({ 'POST /git/refs': { status: 201, body: {} } })
    await createGithubApi(fetch).createBranch('o/r', 'tok', 'workspace', 'deadbeef')
    expect(calls[0].body).toEqual({ ref: 'refs/heads/workspace', sha: 'deadbeef' })
  })

  it('refuses to say a branch was created when GitHub says otherwise', async () => {
    const { fetch } = fakeFetch({
      'POST /git/refs': { status: 422, body: 'Reference already exists' },
    })
    await expect(createGithubApi(fetch).createBranch('o/r', 'tok', 'w', 'sha')).rejects.toThrow(
      /422/,
    )
  })

  it('merges one branch or commit into another and returns where the base is', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /merges': { status: 201, body: { sha: 'merged1' } },
    })
    const result = await createGithubApi(fetch).mergeBranch('o/r', 'tok', 'develop', 'a'.repeat(40))
    expect(result).toEqual({ sha: 'merged1', changed: true })
    expect(calls[0].body).toMatchObject({ base: 'develop', head: 'a'.repeat(40) })
  })

  it('reads where the base is when it already had everything', async () => {
    const { fetch } = fakeFetch({
      'POST /merges': { status: 204, body: '' },
      'GET /git/ref/heads/develop': { status: 200, body: { object: { sha: 'head1' } } },
    })
    expect(await createGithubApi(fetch).mergeBranch('o/r', 'tok', 'develop', 'x')).toEqual({
      sha: 'head1',
      changed: false,
    })
  })

  it('fails on a conflict and on a branch the App cannot write to', async () => {
    const conflict = fakeFetch({ 'POST /merges': { status: 409, body: 'Merge conflict' } })
    await expect(
      createGithubApi(conflict.fetch).mergeBranch('o/r', 'tok', 'd', 'x'),
    ).rejects.toThrow(/409/)
    const protectedBranch = fakeFetch({ 'POST /merges': { status: 403, body: 'protected' } })
    await expect(
      createGithubApi(protectedBranch.fetch).mergeBranch('o/r', 'tok', 'd', 'x'),
    ).rejects.toThrow(/403/)
  })
})

describe('what a release with changesets needs to read', () => {
  it('lists the names in a directory at a ref, and nothing when the directory is not there', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /contents/.changeset': {
        status: 200,
        body: [{ name: 'config.json' }, { name: 'README.md' }, { name: 'brave-fox.md' }],
      },
    })
    expect(await createGithubApi(fetch).listDirectory('o/r', 't', '.changeset', 'develop')).toEqual(
      ['config.json', 'README.md', 'brave-fox.md'],
    )
    expect(calls[0].url).toBe('/contents/.changeset?ref=develop')
    const none = fakeFetch({ 'GET /contents/.changeset': { status: 404 } })
    expect(
      await createGithubApi(none.fetch).listDirectory('o/r', 't', '.changeset', 'develop'),
    ).toBeUndefined()
  })

  it('throws when the path is a file, not a directory', async () => {
    const { fetch } = fakeFetch({
      'GET /contents/.changeset': { status: 200, body: { name: '.changeset', type: 'file' } },
    })
    await expect(
      createGithubApi(fetch).listDirectory('o/r', 't', '.changeset', 'develop'),
    ).rejects.toThrow(/not a directory/)
  })

  it('reads the full releases published since a time, leaving pre-releases and drafts out', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /releases': {
        status: 200,
        body: [
          {
            tag_name: '@getloopscale/loopzero-ui@1.13.0',
            html_url: 'https://github.com/o/r/releases/tag/u',
            prerelease: false,
            draft: false,
            published_at: '2026-11-11T12:00:00Z',
          },
          {
            tag_name: 'pre/7-abc',
            html_url: 'p',
            prerelease: true,
            draft: false,
            published_at: '2026-11-11T12:00:00Z',
          },
          { tag_name: 'draft', html_url: 'd', prerelease: false, draft: true, published_at: null },
          {
            tag_name: '@getloopscale/loopzero-ui@1.12.2',
            html_url: 'old',
            prerelease: false,
            draft: false,
            published_at: '2026-09-25T21:13:42Z',
          },
        ],
      },
    })
    expect(
      await createGithubApi(fetch).releasesSince('o/r', 't', new Date('2026-11-11T11:00:00Z')),
    ).toEqual([
      {
        tag: '@getloopscale/loopzero-ui@1.13.0',
        url: 'https://github.com/o/r/releases/tag/u',
        publishedAt: new Date('2026-11-11T12:00:00Z'),
      },
    ])
    expect(calls[0].url).toContain('per_page=100')
  })

  it('lists the workflow runs a tag started, by the tag as the branch of the run', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /actions/runs': {
        status: 200,
        body: {
          workflow_runs: [
            {
              name: 'Release',
              status: 'completed',
              conclusion: 'failure',
              head_sha: 'abc',
              html_url: 'https://github.com/o/r/actions/runs/9',
            },
          ],
        },
      },
    })
    expect(await createGithubApi(fetch).workflowRunsOnTag('o/r', 't', 'v1.0.0')).toEqual([
      {
        name: 'Release',
        status: 'completed',
        conclusion: 'failure',
        headSha: 'abc',
        url: 'https://github.com/o/r/actions/runs/9',
      },
    ])
    expect(calls[0].url).toContain('head_branch=v1.0.0')
    expect(calls[0].url).toContain('event=push')
  })

  it('says whether a commit is in the history of another', async () => {
    const answer = (status: string) =>
      fakeFetch({ 'GET /compare/old...new': { status: 200, body: { status } } }).fetch
    const api = (status: string) => createGithubApi(answer(status))
    expect(await api('ahead').contains('o/r', 't', 'new', 'old')).toBe(true)
    expect(await api('identical').contains('o/r', 't', 'new', 'old')).toBe(true)
    expect(await api('behind').contains('o/r', 't', 'new', 'old')).toBe(false)
    expect(await api('diverged').contains('o/r', 't', 'new', 'old')).toBe(false)
  })

  it('reads when a pull request was merged', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [
          {
            number: 171,
            html_url: 'u',
            head: { sha: 'abc' },
            draft: false,
            state: 'closed',
            merged_at: '2026-09-25T21:12:10Z',
          },
        ],
      },
    })
    expect(
      (await createGithubApi(fetch).findPullRequest('o/r', 't', 'changeset-release/main'))
        ?.mergedAt,
    ).toEqual(new Date('2026-09-25T21:12:10Z'))
  })
  it('lists the open pull requests from a branch of the repository into a base, with where each comes from', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [
          {
            number: 1738,
            html_url: 'u',
            draft: false,
            head: { sha: 'abc', ref: 'main', repo: { full_name: 'o/r' } },
            base: { ref: 'workspace' },
          },
          {
            number: 5,
            html_url: 'v',
            draft: true,
            head: { sha: 'def', ref: 'main', repo: null },
            base: { ref: 'workspace' },
          },
        ],
      },
    })

    const found = await createGithubApi(fetch).openPullRequestsBetween(
      'o/r',
      't',
      'main',
      'workspace',
    )

    expect(found).toEqual([
      {
        number: 1738,
        url: 'u',
        headSha: 'abc',
        headRef: 'main',
        headRepo: 'o/r',
        baseRef: 'workspace',
        draft: false,
      },
      {
        number: 5,
        url: 'v',
        headSha: 'def',
        headRef: 'main',
        headRepo: undefined,
        baseRef: 'workspace',
        draft: true,
      },
    ])
    expect(calls[0].url).toBe('/pulls?state=open&head=o:main&base=workspace&per_page=100')
  })
})

describe('lists read past their first page', () => {
  const pages = (first: unknown[], second: unknown[]) => {
    const seen: string[] = []
    const fetch = async (url: string) => {
      seen.push(url)
      const page = Number(new URL(url).searchParams.get('page'))
      return new Response(JSON.stringify(page === 1 ? first : page === 2 ? second : []), {
        status: 200,
      })
    }
    return { fetch, seen }
  }
  const release = (tag: string, published: string) => ({
    tag_name: tag,
    html_url: `u/${tag}`,
    prerelease: false,
    draft: false,
    published_at: published,
  })

  it('finds a release on the second page and keeps the filter', async () => {
    const { fetch } = pages(
      Array.from({ length: 100 }, (_, i) => release(`old${i}`, '2026-01-01T00:00:00Z')),
      [
        release('late', '2026-11-12T00:00:00Z'),
        { ...release('draft', '2026-11-12T00:00:00Z'), draft: true },
      ],
    )
    expect(
      await createGithubApi(fetch).releasesSince('o/r', 't', new Date('2026-11-11T00:00:00Z')),
    ).toEqual([{ tag: 'late', url: 'u/late', publishedAt: new Date('2026-11-12T00:00:00Z') }])
  })

  it('finds a comment on the second page, keeping since', async () => {
    const comment = (id: number) => ({
      id,
      body: `c${id}`,
      user: { login: 'owner', type: 'User' },
      author_association: 'OWNER',
      created_at: '2026-11-12T00:00:00Z',
    })
    const { fetch, seen } = pages(
      Array.from({ length: 100 }, (_, i) => comment(i)),
      [comment(100)],
    )
    const comments = await createGithubApi(fetch).listIssueComments(
      'o/r',
      't',
      7,
      new Date('2026-11-11T00:00:00Z'),
    )
    expect(comments).toHaveLength(101)
    expect(comments.at(-1)).toMatchObject({ id: '100', body: 'c100', author: 'owner' })
    expect(new URL(seen[1]).searchParams.get('since')).toBe('2026-11-11T00:00:00.000Z')
  })

  it("names a comment's author by GitHub's numeric id when GitHub gives it", async () => {
    const { fetch } = pages(
      [
        {
          id: 1,
          body: 'b',
          user: { login: 'factory[bot]', type: 'Bot', id: 42 },
          author_association: 'NONE',
          created_at: '2026-11-12T00:00:00Z',
        },
        {
          id: 2,
          body: 'c',
          user: null,
          author_association: 'NONE',
          created_at: '2026-11-12T00:00:00Z',
        },
      ],
      [],
    )
    const [one, two] = await createGithubApi(fetch).listIssueComments(
      'o/r',
      't',
      7,
      new Date('2026-11-11T00:00:00Z'),
    )
    expect(one.authorId).toBe(42)
    expect(two.authorId).toBeUndefined()
  })
})

describe('listRepositoryIssueComments (#1926)', () => {
  const comment = (id: number, issue = 7) => ({
    id,
    body: `c${id}`,
    user: { login: 'owner', type: 'User', id: 1 },
    author_association: 'OWNER',
    created_at: '2026-11-12T00:00:00Z',
    issue_url: `https://api.github.com/repos/o/r/issues/${issue}`,
  })
  const serve = (pageOf: (page: number) => unknown[]) => {
    const seen: string[] = []
    const fetch = async (url: string) => {
      seen.push(url)
      return new Response(JSON.stringify(pageOf(Number(new URL(url).searchParams.get('page')))), {
        status: 200,
      })
    }
    return { fetch, seen }
  }

  it("reads every page of the repository's comments since a time, oldest first, with each issue's number", async () => {
    const { fetch, seen } = serve((page) =>
      page === 1
        ? Array.from({ length: 100 }, (_, i) => comment(i, i % 2 ? 7 : 8))
        : page === 2
          ? [comment(99, 7), comment(100, 9)]
          : [],
    )
    const { comments, complete } = await createGithubApi(fetch).listRepositoryIssueComments(
      'o/r',
      't',
      new Date('2026-11-11T00:00:00Z'),
    )
    expect(complete).toBe(true)
    // A comment a later page repeats is kept once.
    expect(comments).toHaveLength(101)
    expect(comments[0]).toMatchObject({ id: '0', issueNumber: 8, author: 'owner', authorId: 1 })
    expect(comments.at(-1)).toMatchObject({ id: '100', issueNumber: 9, body: 'c100' })
    expect(seen).toHaveLength(2)
    const url = new URL(seen[0])
    expect(url.pathname).toBe('/repos/o/r/issues/comments')
    expect(url.searchParams.get('since')).toBe('2026-11-11T00:00:00.000Z')
    expect(url.searchParams.get('sort')).toBe('created')
    expect(url.searchParams.get('direction')).toBe('asc')
    expect(url.searchParams.get('per_page')).toBe('100')
  })

  it('says the listing is incomplete, rather than throw, once it ran past the pages it may read', async () => {
    let next = 0
    const { fetch, seen } = serve(() => Array.from({ length: 100 }, () => comment(next++)))
    const { comments, complete } = await createGithubApi(fetch).listRepositoryIssueComments(
      'o/r',
      't',
      new Date('2026-11-11T00:00:00Z'),
    )
    expect(complete).toBe(false)
    expect(seen).toHaveLength(20)
    expect(comments).toHaveLength(2_000)
  })
})

describe('checkReports past the first page', () => {
  const report = (name: string, conclusion = 'success') => ({
    name,
    status: 'completed',
    conclusion,
    html_url: `u/${name}`,
    output: { summary: `${name} said` },
  })
  const status = (context: string) => ({
    context,
    state: 'failure',
    description: `${context} failed`,
    target_url: `s/${context}`,
  })
  const reports = (runs: (page: number) => unknown, statuses: (page: number) => unknown) => {
    return async (url: string) => {
      const u = new URL(url)
      const page = Number(u.searchParams.get('page'))
      const body = u.pathname.endsWith('/check-runs') ? runs(page) : statuses(page)
      return new Response(JSON.stringify(body), { status: 200 })
    }
  }

  it('reads a required check that is the 101st run on the commit as reported', async () => {
    const fetch = reports(
      (page) => ({
        total_count: 101,
        check_runs:
          page === 1
            ? Array.from({ length: 100 }, (_, i) => report(`c${i}`))
            : [report('required', 'failure')],
      }),
      () => ({ state: 'success', total_count: 0, statuses: [] }),
    )
    const found = await createGithubApi(fetch).checkReports('o/r', 't', 'abc')
    expect(found).toHaveLength(101)
    expect(found.at(-1)).toEqual({
      name: 'required',
      state: 'failure',
      detail: 'required said',
      url: 'u/required',
    })
  })

  it('reads the statuses past the first page with what they said', async () => {
    const fetch = reports(
      () => ({ total_count: 0, check_runs: [] }),
      (page) => ({
        state: 'failure',
        total_count: 101,
        statuses:
          page === 1 ? Array.from({ length: 100 }, (_, i) => status(`s${i}`)) : [status('late')],
      }),
    )
    const found = await createGithubApi(fetch).checkReports('o/r', 't', 'abc')
    expect(found).toHaveLength(101)
    expect(found.at(-1)).toEqual({
      name: 'late',
      state: 'failure',
      detail: 'late failed',
      url: 's/late',
    })
  })

  it('refuses to answer when a page comes back empty before the reported total', async () => {
    const fetch = reports(
      (page) => ({ total_count: 3, check_runs: page === 1 ? [report('a')] : [] }),
      () => ({ state: 'success', total_count: 0, statuses: [] }),
    )
    await expect(createGithubApi(fetch).checkReports('o/r', 't', 'abc')).rejects.toThrow(
      /1 of 3 reports, not all of them read/,
    )
  })

  it('refuses to answer when the reports run past what it reads', async () => {
    const fetch = reports(
      () => ({ total_count: 1_000_000, check_runs: [report('x')] }),
      () => ({ state: 'success', total_count: 0, statuses: [] }),
    )
    await expect(createGithubApi(fetch).checkReports('o/r', 't', 'abc')).rejects.toThrow(
      /more than 2000 reports, not all of them read/,
    )
  })
})

describe('what integrating through the repository CI needs', () => {
  it('names the checks the integration branch requires, from its protection and its rulesets', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /branches/workspace': {
        status: 200,
        body: {
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: {
              contexts: ['CI', 'Lint'],
              checks: [{ context: 'CI', app_id: 15368 }],
            },
          },
        },
      },
      'GET /rules/branches/workspace': {
        status: 200,
        body: [
          { type: 'deletion' },
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'Types' }, { context: 'Lint' }] },
          },
        ],
      },
    })

    expect(await createGithubApi(fetch).requiredChecks('o/r', 't', 'workspace')).toEqual([
      'CI',
      'Lint',
      'Types',
    ])
    expect(calls.map((c) => c.url)).toEqual(['/branches/workspace', '/rules/branches/workspace'])
  })

  it('requires nothing of a branch with no protection and no rulesets', async () => {
    const { fetch } = fakeFetch({
      'GET /branches/workspace': {
        status: 200,
        body: {
          protected: false,
          protection: {
            enabled: false,
            required_status_checks: { contexts: [], checks: [], enforcement_level: 'off' },
          },
        },
      },
      'GET /rules/branches/workspace': { status: 200, body: [] },
    })

    expect(await createGithubApi(fetch).requiredChecks('o/r', 't', 'workspace')).toEqual([])
  })

  it('throws when the integration branch cannot be read, rather than merging past its rules', async () => {
    const { fetch } = fakeFetch({ 'GET /branches/workspace': { status: 404 } })
    await expect(createGithubApi(fetch).requiredChecks('o/r', 't', 'workspace')).rejects.toThrow(
      /404 reading the branch workspace of o\/r/,
    )
  })

  it('reads the merge queue a ruleset puts in front of a branch, with its merge method', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /rules/branches/develop': {
        status: 200,
        body: [
          { type: 'required_status_checks', parameters: { required_status_checks: [] } },
          { type: 'merge_queue', parameters: { merge_method: 'REBASE' } },
        ],
      },
    })
    expect(await createGithubApi(fetch).mergeQueue('o/r', 't', 'develop')).toEqual({
      mergeMethod: 'REBASE',
    })
    expect(calls.map((c) => c.url)).toEqual(['/rules/branches/develop'])
  })

  it('finds no merge queue on a branch whose rules hold none, or that has no rules', async () => {
    const none = fakeFetch({
      'GET /rules/branches/develop': { status: 200, body: [{ type: 'deletion' }] },
    })
    expect(await createGithubApi(none.fetch).mergeQueue('o/r', 't', 'develop')).toBeUndefined()
    const missing = fakeFetch({ 'GET /rules/branches/develop': { status: 404 } })
    expect(await createGithubApi(missing.fetch).mergeQueue('o/r', 't', 'develop')).toBeUndefined()
  })

  it('throws when the rules of a branch cannot be read, rather than saying it has no merge queue', async () => {
    const { fetch } = fakeFetch({ 'GET /rules/branches/develop': { status: 500 } })
    await expect(createGithubApi(fetch).mergeQueue('o/r', 't', 'develop')).rejects.toThrow(/500/)
  })

  it('reads a pull request by number, with its merge commit and whether auto-merge is on', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': {
        status: 200,
        body: {
          number: 12,
          html_url: 'https://github.com/o/r/pull/12',
          state: 'closed',
          merged: true,
          merge_commit_sha: 'm1',
          merged_at: '2026-11-12T13:00:00Z',
          head: { sha: 'h1' },
          auto_merge: { merge_method: 'merge' },
          mergeable_state: 'clean',
          draft: false,
          merged_by: { login: 'loopscalefactory[bot]', id: 4242, type: 'Bot', node_id: 'x' },
        },
      },
    })

    expect(await createGithubApi(fetch).readPullRequest('o/r', 't', 12)).toEqual({
      number: 12,
      url: 'https://github.com/o/r/pull/12',
      state: 'closed',
      merged: true,
      mergeCommitSha: 'm1',
      mergedAt: new Date('2026-11-12T13:00:00Z'),
      headSha: 'h1',
      autoMerge: true,
      mergeableState: 'clean',
      draft: false,
      // Who merged it, as GitHub names the account: the App merges as its bot user (#1073).
      mergedBy: { login: 'loopscalefactory[bot]', id: 4242, type: 'Bot' },
    })
  })

  it('reads whether an open pull request is a draft, and names no merger for one that is not merged', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': {
        status: 200,
        body: {
          number: 12,
          html_url: 'u',
          state: 'open',
          merged: false,
          merge_commit_sha: null,
          head: { sha: 'h1' },
          auto_merge: null,
          mergeable_state: 'draft',
          draft: true,
          merged_by: null,
        },
      },
    })

    const read = await createGithubApi(fetch).readPullRequest('o/r', 't', 12)
    expect(read).toMatchObject({ draft: true, merged: false })
    expect(read).not.toHaveProperty('mergedBy')
  })

  it('has no merge commit for a pull request that is not merged', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': {
        status: 200,
        body: {
          number: 12,
          html_url: 'u',
          state: 'open',
          merged: false,
          merge_commit_sha: 'test-merge',
          head: { sha: 'h1' },
          base: { ref: 'integration' },
          auto_merge: null,
          mergeable_state: 'dirty',
        },
      },
    })

    expect(await createGithubApi(fetch).readPullRequest('o/r', 't', 12)).toMatchObject({
      merged: false,
      mergeCommitSha: undefined,
      mergedAt: undefined,
      autoMerge: false,
      mergeableState: 'dirty',
      baseRef: 'integration',
    })
  })

  it('turns auto-merge on as a merge commit, pinned to the verified head', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { data: { enablePullRequestAutoMerge: { pullRequest: { number: 12 } } } },
      },
    })

    await createGithubApi(fetch).enableAutoMerge('o/r', 'tok', 12, 'abc')

    const graphql = calls.find((c) => c.url.includes('graphql'))!
    expect(graphql.auth).toBe('Bearer tok')
    expect((graphql.body as { variables: object }).variables).toEqual({
      id: 'PR_12',
      sha: 'abc',
    })
    expect(JSON.stringify(graphql.body)).toContain('enablePullRequestAutoMerge')
    expect(JSON.stringify(graphql.body)).toContain('mergeMethod: MERGE')
    expect(JSON.stringify(graphql.body)).toContain('expectedHeadOid: $sha')
  })

  it('says what to configure when GitHub will not turn auto-merge on', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { errors: [{ message: 'Auto merge is not allowed for this repository' }] },
      },
    })

    const refused = createGithubApi(fetch).enableAutoMerge('o/r', 't', 12, 'abc')

    await expect(refused).rejects.toBeInstanceOf(AutoMergeRefused)
    await expect(refused).rejects.toThrow(
      /o\/r#12.*Auto merge is not allowed for this repository.*Allow auto-merge.*merge commits/,
    )
  })

  it('tells a refusal because the pull request is already mergeable (clean or unstable) from any other refusal', () => {
    const clean = new AutoMergeRefused('o/r', 12, 'Pull request Pull request is in clean status')
    const notAllowed = new AutoMergeRefused(
      'o/r',
      12,
      'Auto merge is not allowed for this repository',
    )
    const unstable = new AutoMergeRefused(
      'o/r',
      12,
      'Pull request Pull request is in unstable status',
    )

    expect(clean.pullRequestIsClean).toBe(true)
    expect(notAllowed.pullRequestIsClean).toBe(false)
    // Unstable: the required checks passed and only a check the branch does not require is red or pending.
    expect(unstable.pullRequestIsClean).toBe(true)
  })

  it('tells a refusal because the pull request is a draft from any other refusal', () => {
    const refused = (why: string) => new AutoMergeRefused('o/r', 12, why).pullRequestIsDraft

    expect(refused('Pull request Pull request is a draft')).toBe(true)
    expect(refused('Draft pull requests cannot be merged')).toBe(true)
    expect(refused('Pull request Pull request is in clean status')).toBe(false)
    expect(refused('Auto merge is not allowed for this repository')).toBe(false)
  })

  describe('autoMergeOrMergeable', () => {
    const pull = { repo: 'o/r', token: 't', number: 12, sha: 'abc' }
    const refusing = (error: Error) => ({
      enableAutoMerge: async () => {
        throw error
      },
    })

    it('waits for the checks once auto-merge is on, pinned to the sha', async () => {
      const calls: unknown[][] = []
      const api = { enableAutoMerge: async (...args: unknown[]) => void calls.push(args) }

      await expect(autoMergeOrMergeable(api, pull)).resolves.toBe('waiting')
      expect(calls).toEqual([['o/r', 't', 12, 'abc']])
    })

    it('says the pull request is mergeable when GitHub refuses because it is clean', async () => {
      const clean = new AutoMergeRefused('o/r', 12, 'Pull request Pull request is in clean status')

      await expect(autoMergeOrMergeable(refusing(clean), pull)).resolves.toBe('mergeable')
    })

    it('says the pull request is mergeable when GitHub refuses because it is unstable', async () => {
      // The release of getloopscale/loopzero-gateways (#737) was refused this way while its required checks were green.
      const unstable = new AutoMergeRefused(
        'o/r',
        12,
        'Pull request Pull request is in unstable status',
      )

      await expect(autoMergeOrMergeable(refusing(unstable), pull)).resolves.toBe('mergeable')
    })

    it('throws any other refusal as it came', async () => {
      const notAllowed = new AutoMergeRefused('o/r', 12, 'Auto merge is not allowed')

      await expect(autoMergeOrMergeable(refusing(notAllowed), pull)).rejects.toBe(notAllowed)
    })

    describe('when the refusal says the pull request is a draft', () => {
      const draft = () => new AutoMergeRefused('o/r', 12, 'Pull request Pull request is a draft')
      /** A GitHub that refuses a draft `refusals` times, then turns auto-merge on. */
      const draftFor = (refusals: number) => {
        const log: string[] = []
        const api = {
          enableAutoMerge: async () => {
            log.push('auto-merge')
            if (log.filter((l) => l === 'auto-merge').length <= refusals) throw draft()
          },
        }
        const ready = async () => void log.push('ready')
        return { api, ready, log }
      }

      it('marks it ready and asks once more', async () => {
        const { api, ready, log } = draftFor(1)

        await expect(autoMergeOrMergeable(api, pull, ready)).resolves.toBe('waiting')
        expect(log).toEqual(['auto-merge', 'ready', 'auto-merge'])
      })

      it('throws the second refusal instead of asking a third time', async () => {
        const { api, ready, log } = draftFor(2)

        await expect(autoMergeOrMergeable(api, pull, ready)).rejects.toBeInstanceOf(
          AutoMergeRefused,
        )
        expect(log).toEqual(['auto-merge', 'ready', 'auto-merge'])
      })

      it('says the pull request is mergeable when the second answer is that it is clean', async () => {
        const answers = [
          draft(),
          new AutoMergeRefused('o/r', 12, 'Pull request Pull request is in clean status'),
        ]
        const api = {
          enableAutoMerge: async () => {
            throw answers.shift()
          },
        }

        await expect(autoMergeOrMergeable(api, pull, async () => {})).resolves.toBe('mergeable')
      })

      it('throws it as it came when the caller has no way to mark it ready', async () => {
        const { api, log } = draftFor(1)

        await expect(autoMergeOrMergeable(api, pull)).rejects.toBeInstanceOf(AutoMergeRefused)
        expect(log).toEqual(['auto-merge'])
      })
    })

    it('marks nothing ready for a refusal that is not about a draft', async () => {
      const notAllowed = new AutoMergeRefused('o/r', 12, 'Auto merge is not allowed')
      let readied = 0
      const ready = async () => void (readied += 1)

      await expect(autoMergeOrMergeable(refusing(notAllowed), pull, ready)).rejects.toBe(notAllowed)
      const clean = new AutoMergeRefused('o/r', 12, 'Pull request Pull request is in clean status')
      await expect(autoMergeOrMergeable(refusing(clean), pull, ready)).resolves.toBe('mergeable')
      expect(readied).toBe(0)
    })

    it('throws an error that is not a refusal, even when it mentions a clean status', async () => {
      const failure = new Error('GitHub answered 502: clean status unknown')

      await expect(autoMergeOrMergeable(refusing(failure), pull)).rejects.toBe(failure)
    })
  })

  it('turns auto-merge off', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { data: { disablePullRequestAutoMerge: { pullRequest: { number: 12 } } } },
      },
    })

    await createGithubApi(fetch).disableAutoMerge('o/r', 't', 12)

    const graphql = calls.find((c) => c.url.includes('graphql'))!
    expect(JSON.stringify(graphql.body)).toContain('disablePullRequestAutoMerge')
    expect((graphql.body as { variables: object }).variables).toEqual({ id: 'PR_12' })
  })

  it('makes a pull request a draft again, through GraphQL', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { data: { convertPullRequestToDraft: { pullRequest: { number: 12 } } } },
      },
    })

    await createGithubApi(fetch).convertToDraft('o/r', 't', 12)

    const graphql = calls.filter((c) => c.url.includes('graphql'))
    expect(graphql).toHaveLength(1)
    expect((graphql[0].body as { query: string }).query).toContain(
      'convertPullRequestToDraft(input: { pullRequestId: $id })',
    )
    expect((graphql[0].body as { variables: object }).variables).toEqual({ id: 'PR_12' })
  })

  it('throws with what GitHub said when it will not make a pull request a draft', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': {
        status: 200,
        body: { errors: [{ message: 'Resource not accessible by integration' }] },
      },
    })

    await expect(createGithubApi(fetch).convertToDraft('o/r', 't', 12)).rejects.toThrow(
      /o\/r#12 a draft: Resource not accessible by integration/,
    )
  })

  it('throws when auto-merge cannot be turned off', async () => {
    const { fetch } = fakeFetch({
      'GET /pulls/12': { status: 200, body: { node_id: 'PR_12' } },
      'POST https://api.github.com/graphql': { status: 502, body: {} },
    })
    await expect(createGithubApi(fetch, noWait).disableAutoMerge('o/r', 't', 12)).rejects.toThrow(
      /GitHub answered 502 changing o\/r#12/,
    )
  })

  it('reports each check on a commit with what it said and where to read it', async () => {
    const { fetch } = fakeFetch({
      'GET /commits/abc/check-runs': {
        status: 200,
        body: {
          check_runs: [
            {
              name: 'CI',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/o/r/runs/1',
              output: { title: 't', summary: 'two tests failed', text: 'at foo.test.ts:3' },
            },
            { name: 'Lint', status: 'in_progress', conclusion: null, html_url: 'l', output: {} },
            { name: 'Skip', status: 'completed', conclusion: 'skipped', html_url: 's', output: {} },
          ],
        },
      },
      'GET /commits/abc/status': {
        status: 200,
        body: {
          state: 'failure',
          total_count: 1,
          statuses: [
            { context: 'socket', state: 'error', description: 'down', target_url: 'https://x' },
          ],
        },
      },
    })

    expect(await createGithubApi(fetch).checkReports('o/r', 't', 'abc')).toEqual([
      {
        name: 'CI',
        state: 'failure',
        detail: 'two tests failed\nat foo.test.ts:3',
        url: 'https://github.com/o/r/runs/1',
      },
      { name: 'Lint', state: 'pending', detail: '', url: 'l' },
      { name: 'Skip', state: 'success', detail: '', url: 's' },
      { name: 'socket', state: 'failure', detail: 'down', url: 'https://x' },
    ])
  })

  it('keeps every run of a check that ran more than once on the commit', async () => {
    const run = (conclusion: string, url: string) => ({
      name: 'CI',
      status: 'completed',
      conclusion,
      html_url: url,
      output: {},
    })
    const { fetch } = fakeFetch({
      'GET /commits/abc/check-runs': {
        status: 200,
        body: { check_runs: [run('success', 'push'), run('failure', 'pr')] },
      },
      'GET /commits/abc/status': { status: 200, body: { state: 'pending', total_count: 0 } },
    })

    expect(await createGithubApi(fetch).checkReports('o/r', 't', 'abc')).toEqual([
      { name: 'CI', state: 'success', detail: '', url: 'push' },
      { name: 'CI', state: 'failure', detail: '', url: 'pr' },
    ])
  })
})

describe('what the doctor reads of a repository', () => {
  it('reads the settings the factory depends on, with the merge settings GitHub showed', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /': {
        status: 200,
        body: {
          has_issues: false,
          default_branch: 'trunk',
          allow_auto_merge: false,
          allow_merge_commit: true,
        },
      },
    })

    expect(await createGithubApi(fetch).repositorySettings('o/r', 'tok')).toEqual({
      hasIssues: false,
      defaultBranch: 'trunk',
      allowAutoMerge: false,
      allowMergeCommit: true,
    })
    expect(calls[0]).toMatchObject({ method: 'GET', auth: 'Bearer tok' })
  })

  it('leaves a merge setting undefined, not off, when GitHub leaves it out', async () => {
    const { fetch } = fakeFetch({
      'GET /': { status: 200, body: { has_issues: true, default_branch: 'main' } },
    })

    const settings = await createGithubApi(fetch).repositorySettings('o/r', 't')

    expect(settings.allowAutoMerge).toBeUndefined()
    expect(settings.allowMergeCommit).toBeUndefined()
  })

  it('throws when the settings cannot be read', async () => {
    const { fetch } = fakeFetch({ 'GET /': { status: 502 } })
    await expect(createGithubApi(fetch, noWait).repositorySettings('o/r', 't')).rejects.toThrow(
      /GitHub answered 502 reading o\/r/,
    )
  })

  it('says whether a label exists, and throws on any answer that is neither', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /labels/factory': { status: 200, body: { name: 'factory' } },
      'GET /labels/broken': { status: 500 },
    })
    const api = createGithubApi(fetch, noWait)

    expect(await api.labelExists('o/r', 't', 'factory')).toBe(true)
    expect(await api.labelExists('o/r', 't', 'good first issue')).toBe(false)
    await expect(api.labelExists('o/r', 't', 'broken')).rejects.toThrow(
      /500 reading the label broken of o\/r/,
    )
    expect(calls[1].url).toBe('/labels/good%20first%20issue')
  })

  it('lists the last commits of a branch, newest first as GitHub gives them', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /commits': { status: 200, body: [{ sha: 'c2' }, { sha: 'c1' }] },
    })

    expect(await createGithubApi(fetch).recentCommits('o/r', 't', 'feat/x', 5)).toEqual([
      'c2',
      'c1',
    ])
    expect(calls[0].url).toBe('/commits?sha=feat%2Fx&per_page=5')
  })

  it('throws when the commits of a branch cannot be listed', async () => {
    const { fetch } = fakeFetch({})
    await expect(createGithubApi(fetch).recentCommits('o/r', 't', 'gone', 5)).rejects.toThrow(
      /404 listing the commits of gone on o\/r/,
    )
  })

  it('lists the heads of the pull requests into a branch that changed last, open or not', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': { status: 200, body: [{ head: { sha: 'p2' } }, { head: { sha: 'p1' } }] },
    })

    expect(await createGithubApi(fetch).recentPullRequestHeads('o/r', 't', 'workspace', 3)).toEqual(
      ['p2', 'p1'],
    )
    expect(calls[0].url).toBe(
      '/pulls?state=all&base=workspace&sort=updated&direction=desc&per_page=3',
    )
  })

  it('throws when the pull requests cannot be listed', async () => {
    const { fetch } = fakeFetch({ 'GET /pulls': { status: 403 } })
    await expect(
      createGithubApi(fetch).recentPullRequestHeads('o/r', 't', 'workspace', 3),
    ).rejects.toThrow(/403 listing the pull requests into workspace on o\/r/)
  })
})

describe('a call refused for the rate limit', () => {
  const spent = async () =>
    new Response('{"message":"API rate limit exceeded for installation ID 1."}', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1795000000' },
    })

  it('is thrown as RateLimited with the reset time, not as a plain 403', async () => {
    const error = await createGithubApi(spent, noWait)
      .branchHead('o/r', 't', 'workspace')
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RateLimited)
    expect((error as RateLimited).resetAt.toISOString()).toBe(
      new Date(1_795_000_000_000).toISOString(),
    )
  })

  it('is thrown as RateLimited from a GraphQL change too', async () => {
    const graphqlSpent = async (url: string) =>
      url.endsWith('/graphql') ? spent() : Response.json({ node_id: 'PR_1' })
    await expect(
      createGithubApi(graphqlSpent, noWait).markReadyForReview('o/r', 't', 7, 'T'),
    ).rejects.toBeInstanceOf(RateLimited)
  })
})

describe('commitOf', () => {
  it('answers the commit a tag points at, annotated or not, through the commit endpoint', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /commits/v1.2.0': { status: 200, body: { sha: 'c0ffee' } },
    })
    expect(await createGithubApi(fetch).commitOf('o/r', 't', 'v1.2.0')).toBe('c0ffee')
    expect(calls.map((c) => [c.method, c.url, c.auth])).toEqual([
      ['GET', '/commits/v1.2.0', 'Bearer t'],
    ])
  })

  it('throws when GitHub will not answer', async () => {
    const { fetch } = fakeFetch({})
    await expect(createGithubApi(fetch, noWait).commitOf('o/r', 't', 'v9')).rejects.toThrow(/404/)
  })
})

describe('firstParent', () => {
  it('answers the first parent of a commit', async () => {
    const { fetch } = fakeFetch({
      'GET /commits/abc': { status: 200, body: { parents: [{ sha: 'p1' }, { sha: 'p2' }] } },
    })
    expect(await createGithubApi(fetch).firstParent('o/r', 't', 'abc')).toBe('p1')
  })

  it('answers null for a commit with no parent', async () => {
    const { fetch } = fakeFetch({ 'GET /commits/abc': { status: 200, body: { parents: [] } } })
    expect(await createGithubApi(fetch).firstParent('o/r', 't', 'abc')).toBeNull()
  })

  it('throws when GitHub will not answer', async () => {
    const { fetch } = fakeFetch({})
    await expect(createGithubApi(fetch).firstParent('o/r', 't', 'abc')).rejects.toThrow(/404/)
  })
})

describe('reviews of a pull request', () => {
  it('posts a COMMENT review pinned to the commit', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /pulls/5/reviews': { status: 200, body: { id: 9 } },
    })
    const id = await createGithubApi(fetch, noWait).postPullRequestReview('o/r', 't', 5, {
      sha: 'abc',
      body: 'text',
    })
    expect(id).toBe('9')
    expect(calls[0].body).toEqual({ commit_id: 'abc', body: 'text', event: 'COMMENT' })
  })

  it('fails when GitHub refuses the review', async () => {
    const { fetch } = fakeFetch({ 'POST /pulls/5/reviews': { status: 422 } })
    await expect(
      createGithubApi(fetch, noWait).postPullRequestReview('o/r', 't', 5, { sha: 'a', body: 'b' }),
    ).rejects.toThrow('422')
  })

  it('finds the marked review on a later page of a pull request with many reviews', async () => {
    const pages: string[] = []
    const fetch = async (url: string) => {
      pages.push(url.split('?')[1])
      const page = Number(/[?&]page=(\d+)/.exec(url)![1])
      const reviews =
        page === 1
          ? Array.from({ length: 100 }, () => ({ body: 'someone else', commit_id: 'x' }))
          : [{ body: 'MARK', commit_id: 'abc', user: { login: 'app[bot]' } }]
      return new Response(JSON.stringify(reviews), { status: 200 })
    }
    const found = await createGithubApi(fetch, noWait).reviewedCommits(
      'o/r',
      't',
      5,
      'MARK',
      'app[bot]',
    )
    expect(found).toEqual(['abc'])
    expect(pages).toHaveLength(2)
  })

  it('ignores a review that holds the marker but was not written by the App', async () => {
    const fetch = async () =>
      new Response(
        JSON.stringify([
          { body: 'MARK', commit_id: 'evil', user: { login: 'stranger' } },
          { body: 'MARK', commit_id: 'noauthor', user: null },
          { body: 'MARK', commit_id: 'ours', user: { login: 'app[bot]' } },
        ]),
        { status: 200 },
      )
    expect(
      await createGithubApi(fetch, noWait).reviewedCommits('o/r', 't', 5, 'MARK', 'app[bot]'),
    ).toEqual(['ours'])
  })
})

describe('commitChecks links', () => {
  it('keeps the address of each check run', async () => {
    const { fetch } = fakeFetch({
      'GET /commits/abc/check-runs': {
        status: 200,
        body: {
          total_count: 2,
          check_runs: [
            {
              name: 'check',
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://github.com/o/r/runs/1',
            },
            { name: 'quality', status: 'in_progress', conclusion: null },
          ],
        },
      },
      'GET /commits/abc/status': { status: 200, body: { state: 'pending', total_count: 0 } },
    })

    const checks = await createGithubApi(fetch, noWait).commitChecks('o/r', 't', 'abc')

    expect(checks.checkRuns).toEqual([
      {
        name: 'check',
        status: 'completed',
        conclusion: 'success',
        url: 'https://github.com/o/r/runs/1',
      },
      { name: 'quality', status: 'in_progress', conclusion: null },
    ])
  })
})

describe('pullRequestMismatch', () => {
  const expected = { repository: 'o/r', base: 'main' }

  it('is nothing for a pull request into the base from the repository itself, whatever the case', () => {
    expect(pullRequestMismatch({ number: 3, baseRef: 'main', headRepo: 'O/R' }, expected)).toBe(
      undefined,
    )
  })

  it('names the base a pull request goes into instead', () => {
    expect(pullRequestMismatch({ number: 3, baseRef: 'develop', headRepo: 'o/r' }, expected)).toBe(
      'pull request #3 goes into develop, not into main',
    )
  })

  it('names the fork a pull request comes from, or that it no longer exists', () => {
    expect(pullRequestMismatch({ number: 3, baseRef: 'main', headRepo: 'x/r' }, expected)).toBe(
      'pull request #3 comes from x/r, not from o/r',
    )
    expect(pullRequestMismatch({ number: 3, baseRef: 'main', headRepo: undefined }, expected)).toBe(
      'pull request #3 comes from a repository that no longer exists, not from o/r',
    )
  })
})

describe('createCommit (#1102)', () => {
  it('writes the files over the tree of the parent in one commit, and moves no branch', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /git/commits/p1': { status: 200, body: { tree: { sha: 't1' } } },
      'POST /git/trees': { status: 201, body: { sha: 't2' } },
      'POST /git/commits': { status: 201, body: { sha: 'c2' } },
    })

    const sha = await createGithubApi(fetch, noWait).createCommit('o/r', 'tok', {
      parent: 'p1',
      message: 'add a scorer',
      files: [{ path: 'a.ts', content: 'x' }],
    })

    expect(sha).toBe('c2')
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /git/commits/p1',
      'POST /git/trees',
      'POST /git/commits',
    ])
    expect(calls[1]!.body).toEqual({
      base_tree: 't1',
      tree: [{ path: 'a.ts', mode: '100644', type: 'blob', content: 'x' }],
    })
    expect(calls[2]!.body).toEqual({ message: 'add a scorer', tree: 't2', parents: ['p1'] })
  })

  it('throws with what GitHub answered when it refuses a write', async () => {
    const { fetch } = fakeFetch({
      'GET /git/commits/p1': { status: 200, body: { tree: { sha: 't1' } } },
      'POST /git/trees': { status: 403, body: { message: 'Resource not accessible' } },
    })
    await expect(
      createGithubApi(fetch, noWait).createCommit('o/r', 'tok', {
        parent: 'p1',
        message: 'm',
        files: [],
      }),
    ).rejects.toThrow('GitHub answered 403 writing a tree on o/r')
  })
})

describe('openPullRequestsInto (#1102)', () => {
  it('lists the open pull requests into a branch, with their titles and heads', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /pulls': {
        status: 200,
        body: [
          {
            number: 7,
            html_url: 'https://github.com/o/r/pull/7',
            title: 'a title',
            draft: true,
            head: { sha: 'h', ref: 'factory-scorer/x', repo: { full_name: 'o/r' } },
            base: { ref: 'workspace' },
          },
        ],
      },
    })

    const found = await createGithubApi(fetch, noWait).openPullRequestsInto(
      'o/r',
      'tok',
      'workspace',
    )

    expect(calls[0]!.url).toContain('state=open&base=workspace')
    expect(found).toEqual([
      {
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        title: 'a title',
        draft: true,
        headSha: 'h',
        headRef: 'factory-scorer/x',
        headRepo: 'o/r',
        baseRef: 'workspace',
      },
    ])
  })
})
