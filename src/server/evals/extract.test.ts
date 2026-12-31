import { describe, expect, it } from 'vitest'

import { publicRepositories, toCase, type CaseSources } from './extract'

const candidate = {
  taskId: 3,
  repository: 'o/r',
  issueNumber: 9,
  firstSha: 'f'.repeat(40),
  mergedSha: 'm',
  costUsd: 0.4,
  durationMs: 60_000,
  attempts: 1,
  checks: [{ name: 'tests', command: 'pnpm test' }],
}

const sources = (config: Awaited<ReturnType<CaseSources['config']>>): CaseSources => ({
  issue: async () => ({ title: 'Fix it', body: 'Broken', labels: ['factory', 'bug'] }),
  parentOf: async () => 'b'.repeat(40),
  mergeBase: async () => 'b'.repeat(40),
  config: async () => config,
})

/**
 * A history as GitHub would answer it: each commit's first parent, and the merge base as the nearest commit of `b`'s
 * first-parent chain that `a`'s chain also holds.
 */
function history(parents: Record<string, string>): Pick<CaseSources, 'parentOf' | 'mergeBase'> {
  const chain = (sha: string) => {
    const seen = [sha]
    while (parents[seen[seen.length - 1]]) seen.push(parents[seen[seen.length - 1]])
    return seen
  }
  return {
    parentOf: async (_repo, sha) => {
      if (!parents[sha]) throw new Error(`no parent of ${sha}`)
      return parents[sha]
    },
    mergeBase: async (_repo, a, b) => {
      const ofA = new Set(chain(a))
      const found = chain(b).find((sha) => ofA.has(sha))
      if (!found) throw new Error(`no merge base of ${a} and ${b}`)
      return found
    },
  }
}

describe('toCase base', () => {
  const config = { integrationBranch: 'develop', egress: [] }

  it("starts a case from a task of two runs at the integration branch commit, not at the first run's commit", async () => {
    // develop: base -> later -> merged (squash of the task). factory/126: base -> fix (first run) -> second (last run).
    const made = await toCase(
      { ...candidate, firstSha: 'second', mergedSha: 'merged' },
      {
        ...sources(config),
        ...history({ later: 'base', merged: 'later', fix: 'base', second: 'fix' }),
      },
    )

    expect(made.baseSha).toBe('base')
  })

  it('starts a case of one run from the parent of its first commit', async () => {
    const made = await toCase(
      { ...candidate, firstSha: 'first', mergedSha: 'merged' },
      { ...sources(config), ...history({ later: 'base', merged: 'later', first: 'base' }) },
    )

    expect(made.baseSha).toBe('base')
  })

  it("starts from the parent of the builder's commit when the first checks ran on a fix on top of it", async () => {
    const made = await toCase(
      { ...candidate, firstSha: 'fixed', startSha: 'built', mergedSha: 'merged' },
      {
        ...sources(config),
        ...history({ merged: 'tip', tip: 'base', built: 'base', fixed: 'built' }),
      },
    )

    expect(made.baseSha).toBe('base')
  })
})

describe('toCase risk patterns', () => {
  it("takes the repository's risk patterns, which the case's risk is rated by as a task's is", async () => {
    const made = await toCase(
      candidate,
      sources({ integrationBranch: 'workspace', egress: [], riskPatterns: ['high: src/billing/**'] }),
    )

    expect(made.riskPatterns).toEqual(['high: src/billing/**'])
  })

  it('leaves them out when the repository has none, so the defaults apply', async () => {
    const none = await toCase(candidate, sources({ integrationBranch: 'workspace', egress: [] }))
    const empty = await toCase(
      candidate,
      sources({ integrationBranch: 'workspace', egress: [], riskPatterns: [] }),
    )

    expect(none).not.toHaveProperty('riskPatterns')
    expect(empty).not.toHaveProperty('riskPatterns')
  })
})

describe('publicRepositories', () => {
  it('keeps only the repositories GitHub says are public, reading each once', async () => {
    const visibility: Record<string, boolean | undefined> = { 'o/open': false, 'o/closed': true, 'o/unread': undefined }
    const read: string[] = []

    const found = await publicRepositories(['o/open', 'o/closed', 'o/open', 'o/unread', 'o/broken'], async (repo) => {
      read.push(repo)
      if (repo === 'o/broken') throw new Error('no installation')
      return visibility[repo]
    })

    expect([...found]).toEqual(['o/open'])
    expect(read).toEqual(['o/open', 'o/closed', 'o/unread', 'o/broken'])
  })
})
