import { describe, expect, it } from 'vitest'

import { markedFollowUp } from './business-review'

const marker = '<!-- aifactory:business-review:id -->'
const issue = {
  number: 1,
  title: 'Edited',
  labels: [],
  body: 'Note\n\n' + marker,
  authorId: 42,
  createdAt: new Date(),
}

describe('the factory follow-up footer', () => {
  it('recognizes only the exact final App marker, including after a title or label edit', () => {
    const copies = [
      { ...issue, authorId: 7 },
      { ...issue, body: issue.body + '\n\n<!-- aifactory:request:other -->' },
      { ...issue, body: 'quoted ' + marker },
      { ...issue, body: issue.body.replace(':id', ':id2') },
    ]
    expect(markedFollowUp(copies, 'id', 42)).toBeUndefined()
    expect(markedFollowUp([...copies, issue], 'id', 42)).toEqual(issue)
  })
  it('refuses unknown authorship and conflicting matches', () => {
    const conflicting = { ...issue, body: '<!-- aifactory:business-review:other -->\n\n' + marker }
    expect(() => markedFollowUp([conflicting], 'id', 42)).toThrow('cannot confirm')
    expect(() => markedFollowUp([issue], 'id', undefined)).toThrow('cannot confirm')
    expect(() => markedFollowUp([issue, { ...issue, number: 2 }], 'id', 42)).toThrow(
      'cannot confirm',
    )
  })
})
