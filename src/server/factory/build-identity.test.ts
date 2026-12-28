import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { headCommit, readBuildCommit, writeBuildIdentity } from './build-identity'

const SHA = 'ab40351b'.padEnd(40, '0')

describe('readBuildCommit', () => {
  it('reads the commit the build wrote', () => {
    expect(readBuildCommit(() => JSON.stringify({ commit: SHA }))).toBe(SHA)
  })

  it('is null for a build with no commit, a missing file or something that is not a commit', () => {
    expect(readBuildCommit(() => JSON.stringify({ commit: null }))).toBeNull()
    expect(
      readBuildCommit(() => {
        throw new Error('ENOENT')
      }),
    ).toBeNull()
    expect(readBuildCommit(() => '{not json')).toBeNull()
    expect(readBuildCommit(() => JSON.stringify({ commit: 'ab40351b' }))).toBeNull()
  })
})

describe('writeBuildIdentity', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })
  const dir = () => {
    const root = mkdtempSync(join(tmpdir(), 'build-identity-'))
    roots.push(root)
    return root
  }
  const written = (root: string) =>
    JSON.parse(
      readFileSync(join(root, 'node_modules', '.loopzero', 'build.json'), 'utf8'),
    ) as unknown

  it('writes the commit it is given next to the build', () => {
    const root = dir()
    writeBuildIdentity(root, SHA)
    expect(written(root)).toEqual({ commit: SHA })
  })

  it('writes no commit outside a git checkout', () => {
    const root = dir()
    expect(headCommit(root)).toBeNull()
    writeBuildIdentity(root)
    expect(written(root)).toEqual({ commit: null })
  })
})
