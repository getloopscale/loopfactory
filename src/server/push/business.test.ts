import { describe, expect, it } from 'vitest'

import { requestItemsOf, type RequestRow } from './business'

const at = new Date('2026-12-31T16:00:00Z')

function row(over: Partial<RequestRow>): RequestRow {
  return {
    requestId: 1,
    taskId: 7,
    title: 'Export',
    stage: 'released',
    personId: 3,
    at,
    detail: { tag: 'v1.2.0' },
    questionId: null,
    answer: null,
    ...over,
  }
}

describe('the business push (#1980)', () => {
  it('sends nothing for a released task with no request behind it', () => {
    expect(requestItemsOf([row({ requestId: null, personId: null })])).toEqual([])
  })

  it('sends a released request that waits for its requester', () => {
    expect(requestItemsOf([row({})])).toEqual([
      {
        taskId: 7,
        personId: 3,
        title: 'Export',
        at: at.toISOString(),
        questionId: null,
        versions: ['v1.2.0'],
      },
    ])
  })

  it('sends nothing for a release that did not ship', () => {
    expect(requestItemsOf([row({ detail: { releaseError: 'failed' } })])).toEqual([])
  })

  it('sends an unanswered question of a request only, and none once answered', () => {
    const waiting = { stage: 'waiting' as const, detail: null, questionId: 4 }
    expect(requestItemsOf([row(waiting)]).map((i) => i.questionId)).toEqual([4])
    expect(requestItemsOf([row({ ...waiting, requestId: null })])).toEqual([])
    expect(requestItemsOf([row({ ...waiting, answer: 'Postgres' })])).toEqual([])
  })
})
