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
  config: async () => config,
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
