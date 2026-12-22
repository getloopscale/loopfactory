import { describe, expect, it } from 'vitest'

import { TASK_STAGES } from '../server/db/schema'
import {
  BUSINESS_COLUMNS,
  businessColumn,
  columnSince,
  eventColumn,
  mayTakeMoreRounds,
  REVIEW_WAIT_MS,
  reviewState,
  shipmentOf,
  STAGE_COLUMN,
  STALLED_MS,
  stalled,
  type BusinessColumn,
  type ColumnEvent,
} from './business-board'
import { LANES, laneOf, type Lane } from './lanes'
import { columnOf, type Retryable } from './panel'

/** Every card the Engineering board can show, with every fact the business column reads. */
function everyCard() {
  const cards = []
  for (const stage of TASK_STAGES)
    for (const retryable of [null, 'quota'] as Retryable[])
      for (const resolved of [false, true])
        for (const integrated of [false, true])
          for (const shipped of [false, true])
            for (const answered of [false, true])
              cards.push({
                card: { stage, column: columnOf(stage, retryable, { resolved, integrated }) },
                facts: { shipped, answered },
              })
  return cards
}

/**
 * The business columns each lane of the Engineering board spreads into: the decision for every lane, written down.
 * A `Record` over `Lane`, so a new lane does not compile until it is decided here.
 */
const LANE_COLUMNS: Record<Lane, BusinessColumn[]> = {
  needs_you: ['needs_answer', 'queued', 'with_engineering'],
  todo: ['queued'],
  building: ['being_built'],
  integrating: ['being_built'],
  awaiting_release: ['ready'],
  released: ['live', 'ready'],
  cancelled: ['with_engineering'],
}

describe('the business column of a task', () => {
  it('has a column for every stage the factory records, so a new stage fails here until it gets one', () => {
    for (const stage of TASK_STAGES) expect(BUSINESS_COLUMNS, stage).toContain(STAGE_COLUMN[stage])
    expect(Object.keys(STAGE_COLUMN).sort()).toEqual([...TASK_STAGES].sort())
  })

  it('maps every stage and every lane of the Engineering board to exactly the columns decided for it', () => {
    expect(Object.keys(LANE_COLUMNS).sort()).toEqual([...LANES].sort())
    const seen = new Map<Lane, Set<BusinessColumn>>(LANES.map((lane) => [lane, new Set()]))
    for (const { card, facts } of everyCard()) {
      const column = businessColumn(card, facts)
      expect(BUSINESS_COLUMNS, `${card.stage}/${card.column}`).toContain(column)
      seen.get(laneOf(card))!.add(column)
    }
    for (const lane of LANES)
      expect([...seen.get(lane)!].sort(), lane).toEqual([...LANE_COLUMNS[lane]].sort())
  })

  it('names the columns the issue asks for', () => {
    const facts = { shipped: true, answered: false }
    const at = (stage: (typeof TASK_STAGES)[number], extra = {}, f = facts) =>
      businessColumn({ stage, column: columnOf(stage, null, extra) }, f)
    expect(at('waiting')).toBe('needs_answer')
    expect(at('intake')).toBe('queued')
    for (const stage of ['plan', 'build', 'verify', 'review', 'merge', 'pr'] as const)
      expect(at(stage)).toBe('being_built')
    expect(at('done', { integrated: false })).toBe('being_built')
    expect(at('handoff')).toBe('with_engineering')
    expect(at('failed')).toBe('with_engineering')
    expect(
      businessColumn({ stage: 'failed', column: columnOf('failed', 'environment') }, facts),
    ).toBe('queued')
    expect(at('done', { integrated: true })).toBe('ready')
    expect(at('released')).toBe('live')
  })

  it('keeps a release that did not ship out of Live, and an answered question out of Needs your answer', () => {
    expect(at2('released', { shipped: false, answered: false })).toBe('ready')
    expect(at2('waiting', { shipped: true, answered: true })).toBe('queued')
  })
})

const at2 = (stage: 'released' | 'waiting', facts: { shipped: boolean; answered: boolean }) =>
  businessColumn({ stage, column: columnOf(stage) }, facts)

describe('what a release shipped', () => {
  it('is shipped only without an error, an unpublished mark or a publication still on its way', () => {
    expect(shipmentOf({ tag: 'v1.2.0', url: 'u' })).toEqual({ shipped: true, versions: ['v1.2.0'] })
    expect(
      shipmentOf({ tag: 'a@1.0.0, b@2.0.0', versions: ['a@1.0.0', 'b@2.0.0'] }).versions,
    ).toEqual(['a@1.0.0', 'b@2.0.0'])
    expect(shipmentOf({ releaseError: 'the workflow failed' }).shipped).toBe(false)
    expect(shipmentOf({ tag: 'v1', published: false, releaseError: 'x' })).toEqual({
      shipped: false,
      versions: [],
    })
    expect(shipmentOf({ publishing: 'changesets' }).shipped).toBe(false)
    expect(shipmentOf(null).shipped).toBe(false)
  })

  it('is not shipped without a version, as the catch-up of resolved work on the release branch records it', () => {
    // `catchUpResolved` (factory/resolved-release.ts) enters `released` with no tag.
    expect(shipmentOf({ actor: 'factory', releaseBranch: 'main', resolvedSha: 'abc' })).toEqual({
      shipped: false,
      versions: [],
    })
    expect(shipmentOf({ tag: ' , ' })).toEqual({ shipped: false, versions: [] })
    expect(
      businessColumn(
        { stage: 'released', column: columnOf('released') },
        {
          shipped: shipmentOf({ resolvedSha: 'abc' }).shipped,
          answered: false,
        },
      ),
    ).toBe('ready')
  })
})

describe('how long a card is in its column', () => {
  const e = (stage: ColumnEvent['stage'], at: string, detail: ColumnEvent['detail'] = null) => ({
    stage,
    at: `2026-12-${at}Z`,
    detail,
  })
  const events = [e('intake', '01T00:00:00'), e('plan', '01T01:00:00'), e('build', '01T02:00:00')]

  it('spans the stages of one column and starts again on a return', () => {
    expect(columnSince(events, 'being_built', 'x')).toBe('2026-12-01T01:00:00Z')
    const back = [
      ...events,
      e('waiting', '02T00:00:00'),
      e('intake', '03T00:00:00'),
      e('build', '03T01:00:00'),
    ]
    expect(columnSince(back, 'being_built', 'x')).toBe('2026-12-03T01:00:00Z')
  })

  it('counts a merge that waits for CI as building, and Ready only from the integration', () => {
    const waitingForCi = [...events, e('merge', '01T03:00:00'), e('done', '01T04:00:00', {})]
    expect(columnSince(waitingForCi, 'being_built', 'x')).toBe('2026-12-01T01:00:00Z')
    const integrated = [...waitingForCi, e('done', '02T05:00:00', { mergedSha: 'abc' })]
    expect(columnSince(integrated, 'ready', 'x')).toBe('2026-12-02T05:00:00Z')
    const released = [...integrated, e('released', '03T00:00:00', { releaseError: 'failed' })]
    expect(columnSince(released, 'ready', 'x')).toBe('2026-12-02T05:00:00Z')
    const shipped = [...released, e('released', '04T00:00:00', { tag: 'v2' })]
    expect(columnSince(shipped, 'live', 'x')).toBe('2026-12-04T00:00:00Z')
  })

  it('counts a task a person resolved as Ready from the resolution, and keeps it there through a release that did not ship', () => {
    const resolved = [
      ...events,
      e('failed', '01T03:00:00', { error: 'x' }),
      e('done', '02T00:00:00', { decision: 'resolve', note: 'already fixed' }),
    ]
    expect(columnSince(resolved, 'ready', 'x')).toBe('2026-12-02T00:00:00Z')
    const caughtUp = [...resolved, e('released', '03T00:00:00', { mergeSha: 'abc' })]
    expect(columnSince(caughtUp, 'ready', 'x')).toBe('2026-12-02T00:00:00Z')
  })

  it('counts a request from when it was made on the board when its delivery came late', () => {
    const late = [e('intake', '05T00:00:00')]
    expect(
      columnSince(late, 'queued', '2026-12-05T00:00:00Z', undefined, '2026-12-01T00:00:00Z'),
    ).toBe('2026-12-01T00:00:00Z')
    expect(
      columnSince([], 'queued', '2026-12-05T00:00:00Z', undefined, '2026-12-01T00:00:00Z'),
    ).toBe('2026-12-01T00:00:00Z')
    // Once the task moved on, the new column starts at its own event.
    expect(
      columnSince(
        [...late, e('plan', '05T01:00:00')],
        'being_built',
        'x',
        undefined,
        '2026-12-01T00:00:00Z',
      ),
    ).toBe('2026-12-05T01:00:00Z')
  })

  it('counts a failure as queued only when the factory ran it again by itself', () => {
    const quota = [
      ...events,
      e('failed', '04T00:00:00', { quota: true }),
      e('intake', '04T05:00:00', { automatic: true }),
    ]
    expect(columnSince(quota, 'queued', 'x')).toBe('2026-12-04T00:00:00Z')
    // Retries spent: the failure waited for a person, who started it again; the time with engineering is not queued.
    const exhausted = [
      ...events,
      e('failed', '04T00:00:00', { error: 'socket hang up' }),
      e('intake', '06T00:00:00', { actor: 'owner' }),
    ]
    expect(columnSince(exhausted, 'queued', 'x')).toBe('2026-12-06T00:00:00Z')
    // The last failure is the card's to decide: it knows whether the factory runs it again.
    const last = [...events, e('failed', '04T00:00:00', { error: 'socket hang up' })]
    expect(columnSince(last, 'queued', 'x')).toBe('2026-12-04T00:00:00Z')
    expect(columnSince(last, 'with_engineering', 'x')).toBe('2026-12-04T00:00:00Z')
  })

  it('counts a column no event gives from the latest fact, and from creation with no event', () => {
    const waiting = [...events, e('waiting', '05T00:00:00')]
    expect(columnSince(waiting, 'queued', 'x', '2026-12-05T03:00:00Z')).toBe('2026-12-05T03:00:00Z')
    expect(columnSince([], 'queued', '2026-11-30T00:00:00Z')).toBe('2026-11-30T00:00:00Z')
  })

  it('reads each event the way the card is read', () => {
    expect(eventColumn(e('done', '01T00:00:00', { unchanged: true }))).toBe('ready')
    expect(eventColumn(e('done', '01T00:00:00'))).toBe('being_built')
    expect(eventColumn(e('released', '01T00:00:00', { tag: 'v1' }))).toBe('live')
    expect(eventColumn(e('released', '01T00:00:00', { resolvedSha: 'a' }))).toBe('ready')
    const failed = e('failed', '01T00:00:00', { quota: true })
    expect(eventColumn(failed, e('intake', '01T01:00:00', { automatic: true }))).toBe('queued')
    expect(eventColumn(failed, e('intake', '01T01:00:00'))).toBe('with_engineering')
  })

  it('marks a card waiting on a person stalled from two days, and no other', () => {
    const since = '2026-12-01T00:00:00Z'
    const t = Date.parse(since)
    expect(stalled('needs_answer', since, t + STALLED_MS - 1)).toBe(false)
    expect(stalled('needs_answer', since, t + STALLED_MS)).toBe(true)
    expect(stalled('with_engineering', since, t + STALLED_MS)).toBe(true)
    expect(stalled('being_built', since, t + 10 * STALLED_MS)).toBe(false)
  })
})

describe('the versions that hold a task', () => {
  it('names only the versions the release recorded for the task, not every package it published', () => {
    expect(shipmentOf({ tag: 'a@1.0.0, b@2.0.0', versions: ['a@1.0.0'] })).toEqual({
      shipped: true,
      versions: ['a@1.0.0'],
    })
    expect(shipmentOf({ tag: 'v1.4.0' })).toEqual({ shipped: true, versions: ['v1.4.0'] })
  })

  it('is not live without a version confirmed for the task', () => {
    // The task changed no published package.
    expect(shipmentOf({ tag: 'a@1.0.0, b@2.0.0', versions: [] })).toEqual({
      shipped: false,
      versions: [],
    })
    // Which package holds it could not be read, or an older record names only the release's packages.
    expect(shipmentOf({ tag: 'a@1.0.0, b@2.0.0' })).toEqual({ shipped: false, versions: [] })
    expect(shipmentOf({ tag: 'b@2.0.0' })).toEqual({ shipped: false, versions: [] })
  })
})

describe('the risk hint', () => {
  it('is given for bugs and performance work, not documentation or configuration', () => {
    expect(mayTakeMoreRounds(['bug'])).toBe(true)
    expect(mayTakeMoreRounds(['performance'])).toBe(true)
    expect(mayTakeMoreRounds(['documentation'])).toBe(false)
    expect(mayTakeMoreRounds(['configuration', 'feature'])).toBe(false)
  })
})

describe('the review of a live request (#1194)', () => {
  const since = '2026-12-01T00:00:00.000Z'
  const start = Date.parse(since)
  it('waits seven days, then is not reviewed, never accepted', () => {
    expect(reviewState(since, null, start + REVIEW_WAIT_MS - 1)).toBe('awaiting')
    expect(reviewState(since, null, start + REVIEW_WAIT_MS)).toBe('not_reviewed')
    expect(reviewState(since, null, start + 100 * REVIEW_WAIT_MS)).toBe('not_reviewed')
  })
  it('is what its first action says', () => {
    expect(reviewState(since, { outcome: 'accepted' }, start)).toBe('accepted')
    expect(reviewState(since, { outcome: 'changes_requested' }, start + 2 * REVIEW_WAIT_MS)).toBe(
      'changes_requested',
    )
  })
})
