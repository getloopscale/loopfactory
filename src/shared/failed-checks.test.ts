import { describe, expect, it } from 'vitest'

import { failedChecksOf, failureExcerpt } from './failed-checks'

const row = (id: number, name: string, sha: string, passed: boolean) => ({ id, name, sha, passed })

describe('failedChecksOf', () => {
  it('returns nothing for no evidence', () => {
    expect(failedChecksOf([])).toEqual([])
  })

  it('returns the failing checks of the newest commit only', () => {
    const rows = [
      row(1, 'lint', 'old', false),
      row(2, 'install', 'new', true),
      row(3, 'test', 'new', false),
    ]
    expect(failedChecksOf(rows).map((r) => r.id)).toEqual([3])
  })

  it('leaves out a check that failed and then passed on the same commit', () => {
    const rows = [row(1, 'test', 'a', false), row(2, 'test', 'a', true)]
    expect(failedChecksOf(rows)).toEqual([])
  })

  it('returns nothing when the newest commit passed every check', () => {
    expect(failedChecksOf([row(1, 'test', 'a', false), row(2, 'test', 'b', true)])).toEqual([])
  })

  it('reads the rows in any order', () => {
    const rows = [row(3, 'test', 'b', false), row(1, 'test', 'a', true), row(2, 'lint', 'b', true)]
    expect(failedChecksOf(rows).map((r) => r.id)).toEqual([3])
  })
})

describe('failureExcerpt', () => {
  it('prefers the lines that read as failures over the summary at the end', () => {
    const output = ['ok 71 - fine', 'not ok 72 - always red', '# tests 72', '# fail 1', ''].join(
      '\n',
    )
    expect(failureExcerpt(output)).toBe('not ok 72 - always red')
  })

  it('falls back to the last lines that are not empty', () => {
    expect(failureExcerpt('one\ntwo\n\nthree\nfour\n\n')).toBe('two\nthree\nfour')
  })

  it('cuts a long excerpt', () => {
    const excerpt = failureExcerpt(`not ok 1 - ${'x'.repeat(500)}`)
    expect(excerpt.length).toBeLessThanOrEqual(300)
    expect(excerpt.endsWith('…')).toBe(true)
  })
})
