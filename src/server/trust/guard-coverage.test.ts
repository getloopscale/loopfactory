import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { FetchLike } from '../github/app'
import { createIssuesApi } from '../github/issues-api'
import { createGithubApi } from '../github/pulls'
import { linearWorkSource } from '../linear/source'

/**
 * Every text the factory publishes passes `trust/guard.ts` first (#1956). Two halves: only the three writers below
 * hold a GitHub or Linear write of a comment, an issue, a pull request, a review or a release, and each of their
 * methods that holds one calls the guard before it; and each such method, given a guard that refuses, posts nothing.
 */

const SERVER = join(__dirname, '..')

/** The modules that may write text to GitHub or a tracker, each through the guard. */
const WRITERS = ['github/pulls.ts', 'github/issues-api.ts', 'linear/source.ts']

/** How a write of published text reads in the source: a REST path or body, or a GraphQL mutation. */
const TEXT_WRITES: RegExp[] = [
  /['`]\/issues['`],/, // creating an issue
  /`\/issues\/\$\{[^}`]+\}\/comments`/, // commenting on an issue or a pull request
  /['`]\/issues\/comments\//, // editing a comment
  /`\/issues\/\$\{[^}`]+\}`,\s*\{\s*body\b/, // replacing an issue's body
  /['`]\/pulls['`],/, // opening a pull request
  /`\/pulls\/\$\{[^}`]+\}\/reviews`/, // reviewing a pull request
  /\btarget_commitish:/, // a release and its notes
  /\b(?:createPullRequest|updatePullRequest|revertPullRequest|addComment|addPullRequestReview|addPullRequestReviewComment|createIssue|updateIssue|updateIssueComment|createRelease|commentCreate|issueCreate|commentUpdate)\(input:/, // GraphQL
]

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

const firstWrite = (text: string) =>
  Math.min(
    ...TEXT_WRITES.map((pattern) => {
      const found = pattern.exec(text)
      return found ? found.index : Infinity
    }),
  )

describe('every published text passes the trust guard (#1956)', () => {
  it('only the three writers hold a GitHub or tracker write of published text', () => {
    const writing = sources(SERVER)
      .filter((path) => firstWrite(readFileSync(path, 'utf8')) !== Infinity)
      .map((path) => relative(SERVER, path).split('\\').join('/'))
      .sort()
    expect(writing).toEqual([...WRITERS].sort())
  })

  it('each method of the writers that posts text calls the guard before it posts', () => {
    const unguarded: string[] = []
    let methods = 0
    for (const writer of WRITERS) {
      const text = readFileSync(join(SERVER, writer), 'utf8')
      // The methods of the object each writer answers, indented four spaces.
      const parts = text.split(/\n {4}async (?=\w+\()/).slice(1)
      for (const part of parts) {
        const write = firstWrite(part)
        if (write === Infinity) continue
        methods += 1
        const guarded = part.search(/\bawait guard\(/)
        if (guarded === -1 || guarded > write) unguarded.push(`${writer}: ${part.split('(')[0]}`)
      }
    }
    expect(unguarded).toEqual([])
    // openPullRequest, createRelease, revertPullRequest, markReadyForReview, postPullRequestReview, commentOnIssue,
    // createIssue, updateIssueBody, updateIssueComment and the Linear comment.
    expect(methods).toBe(10)
  })

  it('posts nothing from any text method when the guard refuses', async () => {
    const written: string[] = []
    const fetch: FetchLike = async (url, init) => {
      const method = init?.method ?? 'GET'
      if (method !== 'GET') written.push(`${method} ${url}`)
      // A read of the open pull requests finds none, and the GraphQL node id read finds one.
      return new Response(
        url.includes('/pulls?') ? '[]' : '{"node_id":"N","default_branch":"main"}',
        {
          status: 200,
        },
      )
    }
    const refuse = async () => {
      throw new Error('refused by the guard')
    }
    const api = createGithubApi(fetch, async () => {}, refuse)
    const issues = createIssuesApi(fetch, refuse)
    const linear = linearWorkSource({
      query: async () => {
        written.push('linear')
        return {} as never
      },
      factoryUserId: 'u',
      guard: refuse,
    })
    const posts: (() => Promise<unknown>)[] = [
      () => api.openPullRequest('o/r', 't', { head: 'h', base: 'main', title: 'T', body: 'B' }),
      () =>
        api.createRelease('o/r', 't', {
          tag: 'v1',
          sha: 's',
          name: 'N',
          body: 'B',
          prerelease: false,
        }),
      () => api.revertPullRequest('o/r', 't', 1, { title: 'T', body: 'B' }),
      () => api.markReadyForReview('o/r', 't', 1, 'T'),
      () => api.postPullRequestReview('o/r', 't', 1, { sha: 's', body: 'B' }),
      () => api.commentOnIssue('o/r', 't', 1, 'B'),
      () => issues.createIssue('o/r', 't', { title: 'T', body: 'B' }),
      () => issues.updateIssueBody('o/r', 't', 1, 'B'),
      () => issues.updateIssueComment('o/r', 't', 1, '2', 'B'),
      () => linear.comment('id', 'B'),
    ]
    for (const post of posts) await expect(post()).rejects.toThrow('refused by the guard')
    expect(written).toEqual([])
  })
})

describe('the files of the guard hold no credential (#1956)', () => {
  /** A GitHub token, a fine-grained one, or a console key, as a literal: a scanner reads it as a leaked secret. */
  const CREDENTIAL =
    /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bloopscale_live_[A-Za-z0-9]{8,}/

  /** The guard's modules and every test that feeds it a credential-shaped text. */
  const FILES = [
    'trust/guard.ts',
    'trust/guard-store.ts',
    'trust/guard.test.ts',
    'trust/guard-coverage.test.ts',
    'coordinator/apply.test.ts',
    'factory/run-questions.test.ts',
    'factory/doctor.test.ts',
    '../shared/panel.test.ts',
  ]

  it('builds every fake token at run time instead of writing it out', () => {
    const holding = FILES.filter((file) =>
      CREDENTIAL.test(readFileSync(join(SERVER, file), 'utf8')),
    )
    expect(holding).toEqual([])
  })
})
