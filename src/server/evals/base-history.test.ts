import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { LocalBackend } from '../../test/local-backend'
import { HISTORY_MS, keepOnlyBaseHistory } from './base-history'

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.com']

describe('keepOnlyBaseHistory', () => {
  let root: string
  let clone: string
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', [...IDENTITY, '-C', dir, ...args], { encoding: 'utf8' }).trim()
  const commit = (dir: string, file: string) => {
    writeFileSync(join(dir, file), file)
    git(dir, 'add', file)
    git(dir, 'commit', '-q', '-m', file)
    return git(dir, 'rev-parse', 'HEAD')
  }
  const exists = (sha: string) => {
    try {
      git(clone, 'cat-file', '-e', `${sha}^{commit}`)
      return true
    } catch {
      return false
    }
  }

  let older: string
  let base: string
  let answer: string
  let sideOnly: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'base-history-'))
    const origin = join(root, 'origin')
    execFileSync('git', ['init', '-q', '-b', 'main', origin])
    older = commit(origin, 'older')
    git(origin, 'tag', 'v1', older)
    git(origin, 'switch', '-q', '-c', 'side')
    sideOnly = commit(origin, 'side-only')
    git(origin, 'switch', '-q', 'main')
    base = commit(origin, 'base')
    // What was merged after the base: the case's own answer, and the release that shipped it.
    answer = commit(origin, 'answer')
    git(origin, 'tag', '-a', 'v2', '-m', 'release', answer)
    git(origin, 'switch', '-q', '-c', 'workspace')
    commit(origin, 'later')
    git(origin, 'switch', '-q', 'main')

    clone = join(root, 'clone')
    execFileSync('git', ['clone', '-q', origin, clone])
    git(clone, 'checkout', '-q', '-B', 'factory/1', base)
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('leaves no ref, reflog or object of a commit merged after the base', async () => {
    expect(exists(answer)).toBe(true)

    await keepOnlyBaseHistory(new LocalBackend(), clone, base, 'factory/1')

    expect(git(clone, 'log', '--all', '--format=%H').split('\n')).not.toContain(answer)
    expect(git(clone, 'reflog', 'show', '--all', '--format=%H').split('\n')).not.toContain(answer)
    expect(exists(answer)).toBe(false)
    expect(git(clone, 'tag', '--list')).toBe('v1')
  })

  it('moves each branch to where it meets the base, so a command that names one still runs', async () => {
    await keepOnlyBaseHistory(new LocalBackend(), clone, base, 'factory/1')

    expect(git(clone, 'rev-parse', 'origin/main')).toBe(base)
    expect(git(clone, 'rev-parse', 'origin/workspace')).toBe(base)
    expect(git(clone, 'rev-parse', 'main')).toBe(base)
    expect(git(clone, 'rev-parse', 'origin/side')).toBe(older)
    expect(git(clone, 'rev-parse', 'origin/HEAD')).toBe(base)
    expect(exists(sideOnly)).toBe(false)
  })

  it("keeps the case's branch and its checkout as they were", async () => {
    await keepOnlyBaseHistory(new LocalBackend(), clone, base, 'factory/1')

    expect(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('factory/1')
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(base)
    expect(git(clone, 'status', '--porcelain')).toBe('')
  })

  it('gives the prune the time a large repository needs, not the default command limit', async () => {
    // A gc of the factory's own repository took more than the sandbox's default 30 seconds (#1735's evals:check).
    const limits: (number | undefined)[] = []
    class Timed extends LocalBackend {
      async execute(command: string, options?: { timeoutMs?: number }) {
        limits.push(options?.timeoutMs)
        return super.execute(command)
      }
    }
    await keepOnlyBaseHistory(new Timed(), clone, base, 'factory/1')

    expect(limits).toEqual([HISTORY_MS])
    expect(HISTORY_MS).toBeGreaterThanOrEqual(10 * 60_000)
  })
})
