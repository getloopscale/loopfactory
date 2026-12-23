import { describe, expect, it } from 'vitest'

import { createGithubApi } from '../github/pulls'
import { SELF_DEPLOY_WINDOW } from './decide'
import { githubDeploySource, versionWindow } from './facts'

const noWait = async () => {}

describe('the window of releases the self-deploy cron reads (#1306)', () => {
  it('orders version tags by semver, highest first', () => {
    expect(versionWindow(['v0.26.9', 'v0.26.10', 'v0.27.0'])).toEqual([
      'v0.27.0',
      'v0.26.10',
      'v0.26.9',
    ])
  })

  it('ignores a pre-release tag and a suffixed version', () => {
    expect(versionWindow(['pre/0.27.0-1', 'v1.0.0-rc.1', 'v0.26.9', 'v1', 'v01.0.0'])).toEqual([
      'v0.26.9',
    ])
  })

  it('keeps ten of eleven tags', () => {
    const tags = Array.from({ length: SELF_DEPLOY_WINDOW + 1 }, (_, i) => `v0.26.${i}`)
    const window = versionWindow(tags)
    expect(window).toHaveLength(SELF_DEPLOY_WINDOW)
    expect(window[0]).toBe('v0.26.10')
    expect(window).not.toContain('v0.26.0')
  })

  it('reads 150 tags in exactly one matching-refs request, never paged, and no release object', async () => {
    const seen: string[] = []
    const refs = Array.from({ length: 150 }, (_, i) => ({ ref: `refs/tags/v0.26.${i}` }))
    const api = createGithubApi(async (url) => {
      seen.push(url)
      return Response.json(refs)
    }, noWait)
    const source = githubDeploySource(api, async () => 'token')
    const tags = await source.tags('o/r')
    expect(tags).toHaveLength(150)
    expect(seen).toHaveLength(1)
    expect(new URL(seen[0]).pathname).toBe('/repos/o/r/git/matching-refs/tags/v')
    expect(new URL(seen[0]).search).toBe('')
    expect(versionWindow(tags)[0]).toBe('v0.26.149')
  })

  it('fails the read when GitHub answers something that is not a list of tags', async () => {
    for (const body of [{ message: 'x' }, [{ ref: 'refs/heads/v1' }]]) {
      const api = createGithubApi(async () => Response.json(body), noWait)
      await expect(githubDeploySource(api, async () => 'token').tags('o/r')).rejects.toThrow()
    }
  })

  it('fails the read when GitHub refuses the tags', async () => {
    const api = createGithubApi(async () => new Response('Bad Gateway', { status: 502 }), noWait)
    await expect(githubDeploySource(api, async () => 'token').tags('o/r')).rejects.toThrow()
  })
})
