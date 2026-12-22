import { describe, expect, it } from 'vitest'

import { isAncestor, type Git } from './facts'

const SERVED = 'a'.repeat(40)
const release = { tag: 'v1.2.0', sha: 'b'.repeat(40) }

/** A git that has the release commit after `fetchGives` (or from the start), and answers `ancestor` with its code. */
function git(options: { has: boolean; fetchGives?: boolean; ancestor?: number }) {
  const calls: string[] = []
  let has = options.has
  const run: Git = async (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'cat-file') return { code: has ? 0 : 128, stdout: '' }
    if (args[0] === 'fetch') {
      has = options.fetchGives ?? false
      return { code: 0, stdout: '' }
    }
    return { code: options.ancestor ?? 0, stdout: '' }
  }
  return { calls, run }
}

describe('whether production is behind a release (#1188)', () => {
  it('asks git whether the served commit is an ancestor of the release', async () => {
    expect(await isAncestor(git({ has: true, ancestor: 0 }).run, 'origin', SERVED, release)).toBe(
      true,
    )
    expect(await isAncestor(git({ has: true, ancestor: 1 }).run, 'origin', SERVED, release)).toBe(
      false,
    )
    expect(
      await isAncestor(git({ has: true, ancestor: 128 }).run, 'origin', SERVED, release),
    ).toBeNull()
  })

  it('fetches the tag of a commit the checkout lacks, and cannot tell when it is still missing', async () => {
    const fetched = git({ has: false, fetchGives: true })
    expect(await isAncestor(fetched.run, 'origin', SERVED, release)).toBe(true)
    expect(fetched.calls).toContain('fetch --force origin refs/tags/v1.2.0:refs/tags/v1.2.0')
    expect(await isAncestor(git({ has: false }).run, 'origin', SERVED, release)).toBeNull()
  })
})
