import { describe, expect, it } from 'vitest'

import { configTag, outcomeTags, REVERTED_TAG, revertedTagKey } from './tags'

describe('trace tags', () => {
  it('tags a settled outcome with its label', () => {
    expect(outcomeTags('released')).toEqual(['outcome:released'])
    expect(outcomeTags('sent_back', null)).toEqual(['outcome:sent_back'])
  })

  it('adds reverted for a reverted merge', () => {
    expect(outcomeTags('reverted')).toEqual(['outcome:reverted', REVERTED_TAG])
  })

  it('adds the configuration the pass ran under, as the short merge commit', () => {
    expect(configTag('abcdef1234567')).toBe('config:abcdef1')
    expect(outcomeTags('ci_red', 'abcdef1234567')).toEqual(['outcome:ci_red', 'config:abcdef1'])
  })

  it('keys a reverted tag per pass', () => {
    expect(revertedTagKey(12)).toBe('tag-reverted-12')
  })
})
