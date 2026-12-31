import { describe, expect, it } from 'vitest'

import {
  recoveredDetail,
  revertNumber,
  revertSentence,
  revertStateOf,
  supersededBy,
} from './red-watch'

const release = (id: number, status: string, startedAt: string, repository = 'o/app') => ({
  id,
  repository,
  status,
  tag: `v${id}`,
  startedAt: new Date(startedAt),
})

describe('supersededBy', () => {
  const red = release(2, 'red', '2026-12-01T10:00:00Z')

  it('names the latest green release of the same repository after the red one', () => {
    const later = release(3, 'green', '2026-12-02T10:00:00Z')
    const latest = release(4, 'green', '2026-12-31T10:00:00Z')
    expect(supersededBy(red, [later, latest])).toBe(latest)
  })

  it('is null for an earlier green release, another repository, or a later release that is not green', () => {
    expect(
      supersededBy(red, [
        release(1, 'green', '2026-11-29T10:00:00Z'),
        release(3, 'green', '2026-12-31T10:00:00Z', 'o/other'),
        release(4, 'red', '2026-12-31T10:00:00Z'),
        release(5, 'silent', '2026-12-31T10:00:00Z'),
      ]),
    ).toBeNull()
  })

  it('counts the higher id as later when two releases started at the same time', () => {
    expect(supersededBy(red, [release(3, 'green', '2026-12-01T10:00:00Z')])?.id).toBe(3)
    expect(supersededBy(red, [release(1, 'green', '2026-12-01T10:00:00Z')])).toBeNull()
  })
})

describe('recoveredDetail', () => {
  it('keeps why the watch went red and adds which release ended it', () => {
    const by = release(9, 'green', '2026-12-31T10:00:00Z')
    expect(recoveredDetail('failing: check', by)).toBe(
      'failing: check; ended: v9 of the same branch passed its watch (watch 9)',
    )
    expect(recoveredDetail(null, { ...by, tag: null })).toBe(
      'ended: a later release of the same branch passed its watch (watch 9)',
    )
  })
})

describe('revertNumber', () => {
  it('reads the number from a pull request URL', () => {
    expect(revertNumber('https://github.com/o/app/pull/1018')).toBe(1018)
    expect(revertNumber('https://github.com/o/app/pull/1018/files')).toBe(1018)
    expect(revertNumber('https://github.com/o/app/issues/3')).toBeNull()
  })
})

describe('revertStateOf', () => {
  it('says merged, open or closed as GitHub reports it', () => {
    expect(revertStateOf({ state: 'closed', merged: true })).toBe('merged')
    expect(revertStateOf({ state: 'open', merged: false })).toBe('open')
    expect(revertStateOf({ state: 'closed', merged: false })).toBe('closed')
  })
})

describe('revertSentence', () => {
  const url = 'https://github.com/o/app/pull/41'

  it('states the revert pull request state, never calling an unread one open', () => {
    expect(revertSentence(url, 'open')).toBe('The revert pull request #41 is open.')
    expect(revertSentence(url, 'merged')).toBe('The revert pull request #41 was merged.')
    expect(revertSentence(url, 'closed')).toBe(
      'The revert pull request #41 was closed without merging.',
    )
    expect(revertSentence(url, null)).toBe(
      'The revert pull request #41 was opened; its state has not been read yet.',
    )
    expect(revertSentence(null, null)).toBe('No revert pull request could be opened.')
  })
})
