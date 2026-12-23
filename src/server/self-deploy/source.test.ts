import { describe, expect, it } from 'vitest'

import { createGithubApi } from '../github/pulls'
import { SELF_DEPLOY_WINDOW } from './decide'
import { githubDeploySource } from './facts'

const noWait = async () => {}
const entry = (tag: string, over: { prerelease?: boolean; draft?: boolean; at?: string } = {}) => ({
  tag_name: tag,
  html_url: `https://github.com/o/r/releases/${tag}`,
  prerelease: over.prerelease ?? false,
  draft: over.draft ?? false,
  published_at: over.at ?? '2026-12-22T10:00:00Z',
})

/** A fake GitHub whose release listing answers `pages`, one per page, and `failed` for a page it refuses. */
function github(pages: unknown[][], failed?: number) {
  const seen: number[] = []
  const api = createGithubApi(async (url) => {
    const page = Number(new URL(url).searchParams.get('page') ?? '1')
    seen.push(page)
    if (page === failed) return new Response('Bad Gateway', { status: 502 })
    return Response.json(pages[page - 1] ?? [])
  }, noWait)
  return { source: githubDeploySource(api, async () => 'token'), seen }
}

// A first page where drafts, pre-releases and `pre/` tags crowd out all but five releases.
const crowded = [
  ...Array.from({ length: 30 }, (_, i) => entry(`d${i}`, { draft: true })),
  ...Array.from({ length: 30 }, (_, i) => entry(`p${i}`, { prerelease: true })),
  ...Array.from({ length: 35 }, (_, i) => entry(`pre/${i}`)),
  ...Array.from({ length: 5 }, (_, i) => entry(`v1.${i}`)),
]

describe('the releases the self-deploy cron reads (#1306)', () => {
  it('reads every page, past a first page crowded with drafts and pre-releases', async () => {
    const { source, seen } = github([
      crowded,
      Array.from({ length: 100 }, (_, i) => entry(`v2.${i}`)),
    ])
    const releases = (await source.releases('o/r')).filter((r) => !r.tag.startsWith('pre/'))
    expect(releases.length).toBeGreaterThanOrEqual(SELF_DEPLOY_WINDOW)
    expect(releases.map((r) => r.tag)).toEqual(expect.arrayContaining(['v1.0', 'v2.0', 'v2.4']))
    expect(seen).toEqual([1, 2, 3])
  })

  it('reads past any number of pages of drafts and pre-releases until the tenth release', async () => {
    const excluded = Array.from({ length: 100 }, (_, i) => entry(`d${i}`, { draft: true }))
    const releases = Array.from({ length: SELF_DEPLOY_WINDOW }, (_, i) => entry(`v3.${i}`))
    const { source, seen } = github([...Array.from({ length: 11 }, () => excluded), releases])
    const read = await source.releases('o/r')
    expect(read.map((r) => r.tag)).toEqual(releases.map((r) => r.tag_name))
    expect(seen).toHaveLength(12)
  })

  it('reads the whole listing, so a newer publication on a later page is not left out', async () => {
    const older = Array.from({ length: 100 }, (_, i) =>
      entry(`v1.${i}`, { at: '2026-12-01T00:00:00Z' }),
    )
    const { source, seen } = github([older, [entry('late', { at: '2026-12-22T00:00:00Z' })]])
    const read = await source.releases('o/r')
    expect(read.map((r) => r.tag)).toContain('late')
    expect(seen).toEqual([1, 2])
  })

  it('stops at the end of the listing with fewer releases', async () => {
    const { source, seen } = github([[entry('v1'), entry('v2')]])
    expect((await source.releases('o/r')).map((r) => r.tag)).toEqual(['v1', 'v2'])
    expect(seen).toEqual([1])
  })

  it('fails the listing when a page it needs cannot be read, never a shorter window', async () => {
    const { source } = github([crowded], 2)
    await expect(source.releases('o/r')).rejects.toThrow()
  })
})
