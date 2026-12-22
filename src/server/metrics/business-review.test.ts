import { describe, expect, it } from 'vitest'

import { REVIEW_WAIT_MS } from '../../shared/business-board'

import { reviewObservations } from './business-review'

const LIVE = new Date('2026-12-01T10:00:00Z')
const at = (ms: number) => new Date(LIVE.getTime() + ms)
const HOUR = 3_600_000

describe('reviewObservations', () => {
  it('counts an acceptance as 1 and a request for changes as 0, when they were given', () => {
    const out = reviewObservations(
      [
        { repository: 'a/b', liveAt: LIVE, first: { outcome: 'accepted', at: at(HOUR) } },
        {
          repository: 'a/b',
          liveAt: LIVE,
          first: { outcome: 'changes_requested', at: at(2 * HOUR) },
        },
      ],
      at(3 * HOUR),
    )
    expect(out).toEqual([
      { metric: 'requests_accepted', repository: 'a/b', at: at(HOUR), value: 1 },
      { metric: 'requests_accepted', repository: 'a/b', at: at(2 * HOUR), value: 0 },
    ])
  })

  it('says nothing of a request still inside its seven days', () => {
    expect(
      reviewObservations(
        [{ repository: 'a/b', liveAt: LIVE, first: null }],
        at(REVIEW_WAIT_MS - 1),
      ),
    ).toEqual([])
  })

  it('counts a request nobody reviewed in seven days as not accepted, at the end of the wait', () => {
    expect(
      reviewObservations([{ repository: 'a/b', liveAt: LIVE, first: null }], at(REVIEW_WAIT_MS)),
    ).toEqual([
      { metric: 'requests_accepted', repository: 'a/b', at: at(REVIEW_WAIT_MS), value: 0 },
    ])
  })

  it('never turns a late acceptance into an accepted request', () => {
    const out = reviewObservations(
      [
        {
          repository: 'a/b',
          liveAt: LIVE,
          first: { outcome: 'accepted', at: at(REVIEW_WAIT_MS + HOUR) },
        },
      ],
      at(REVIEW_WAIT_MS + 2 * HOUR),
    )
    expect(out).toEqual([
      { metric: 'requests_accepted', repository: 'a/b', at: at(REVIEW_WAIT_MS), value: 0 },
    ])
  })

  it('ignores a task that never went live', () => {
    expect(reviewObservations([{ repository: 'a/b', liveAt: null, first: null }], at(0))).toEqual(
      [],
    )
  })
})
