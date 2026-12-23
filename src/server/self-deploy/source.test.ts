import { describe, expect, it, vi } from 'vitest'

import { SELF_DEPLOY_WINDOW } from './decide'
import { remoteTags, versionWindow } from './facts'

const sha = 'a'.repeat(40)

describe('the window of releases the self-deploy cron reads (#1306)', () => {
  it('orders version tags by semver, highest first', () => {
    expect(versionWindow(['v0.26.9', 'v0.26.10', 'v0.27.0'])).toEqual([
      'v0.27.0',
      'v0.26.10',
      'v0.26.9',
    ])
  })

  it('orders adjacent version numbers beyond the safe integer range', () => {
    const lower = 'v1.0.9007199254740992'
    const higher = 'v1.0.9007199254740993'
    expect(versionWindow([lower, higher])).toEqual([higher, lower])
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

  it('reads all tags and peels annotated tags in one remote advertisement', async () => {
    const lines = Array.from({ length: 150 }, (_, i) => `${sha}\trefs/tags/v0.26.${i}`)
    const commit = 'b'.repeat(40)
    lines.push(`${commit}\trefs/tags/v0.26.149^{}`)
    const run = vi.fn(async () => lines.join('\n') + '\n')
    const tags = await remoteTags('origin', run)
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledWith(['ls-remote', '--tags', '--', 'origin', 'refs/tags/v*'])
    expect(tags.size).toBe(150)
    expect(tags.get('v0.26.0')).toBe(sha)
    expect(tags.get('v0.26.149')).toBe(commit)
    expect(versionWindow([...tags.keys()])[0]).toBe('v0.26.149')
  })

  it('rejects a malformed or incomplete advertisement in full', async () => {
    for (const line of ['invalid', `${sha}\trefs/heads/v1`, `${sha}\trefs/tags/v1.0.0^{}`]) {
      await expect(
        remoteTags('origin', async () => `${sha}\trefs/tags/v0.26.9\n${line}`),
      ).rejects.toThrow()
    }
  })

  it('reports a failed git read without exposing the remote', async () => {
    await expect(remoteTags('/dev/null/missing')).rejects.toThrow(
      /^git ls-remote failed \([^)]+\)$/,
    )
  })
})
