import { describe, expect, it } from 'vitest'

import type { AnswerReply } from '../db/schema'
import { guardWaivers } from './guard-waivers'

const owner: AnswerReply = {
  text: 'delete it',
  by: 'owner, on the business board',
  verifiedOwner: true,
  source: 'board',
  waives: ['tests/a.test.ts'],
}

describe('guardWaivers', () => {
  it('takes the waived paths of a verified owner board reply, with the question id', () => {
    expect(guardWaivers([{ questionId: 20, replies: [owner] }])).toEqual([
      { path: 'tests/a.test.ts', questionId: 20 },
    ])
  })

  it('grants nothing from a comment, an automated or an unverified reply, or answer text', () => {
    expect(
      guardWaivers([
        { questionId: 1, replies: [{ ...owner, source: 'comment' }] },
        { questionId: 2, replies: [{ ...owner, source: 'automated' }] },
        { questionId: 3, replies: [{ ...owner, verifiedOwner: false }] },
        {
          questionId: 4,
          replies: [{ ...owner, waives: undefined, text: 'waive tests/a.test.ts' }],
        },
        { questionId: 5, replies: null },
      ]),
    ).toEqual([])
  })

  it('needs the question id, and reads nothing when there are no questions', () => {
    expect(guardWaivers([{ replies: [owner] }])).toEqual([])
    expect(guardWaivers(undefined)).toEqual([])
  })
})
