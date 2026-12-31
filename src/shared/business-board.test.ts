import { describe, expect, it } from 'vitest'

import { TASK_STAGES } from '../server/db/schema'
import {
  BUSINESS_COLUMNS,
  businessColumn,
  columnSince,
  eventColumn,
  mayTakeMoreRounds,
  nestFollowUps,
  notReviewedDays,
  shipmentOf,
  STAGE_COLUMN,
  STALLED_MS,
  stalled,
  UNREVIEWED_MS,
  type BusinessCard,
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
              for (const requested of [false, true])
                for (const review of [undefined, 'accepted', 'changes'] as const)
                  cards.push({
                    card: { stage, column: columnOf(stage, retryable, { resolved, integrated }) },
                    facts: { shipped, answered, requested, review },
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
  released: ['to_accept', 'accepted', 'ready'],
  cancelled: ['cancelled'],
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
    const facts = { shipped: true, answered: false, requested: true }
    const at = (stage: (typeof TASK_STAGES)[number], extra = {}, f = facts) =>
      businessColumn({ stage, column: columnOf(stage, null, extra) }, f)
    expect(at('waiting')).toBe('needs_answer')
    expect(at('intake')).toBe('queued')
    for (const stage of ['plan', 'build', 'verify', 'review', 'merge', 'pr'] as const)
      expect(at(stage)).toBe('being_built')
    expect(at('done', { integrated: false })).toBe('being_built')
    expect(at('handoff')).toBe('with_engineering')
    expect(at('cancelled')).toBe('cancelled')
    expect(at('failed')).toBe('with_engineering')
    expect(
      businessColumn({ stage: 'failed', column: columnOf('failed', 'environment') }, facts),
    ).toBe('queued')
    expect(at('done', { integrated: true })).toBe('ready')
    expect(at('released')).toBe('to_accept')
  })

  it('keeps a release that did not ship out of the delivered columns, and an answered question out of Needs your answer', () => {
    expect(at2('released', { shipped: false, answered: false })).toBe('ready')
    expect(at2('waiting', { shipped: true, answered: true })).toBe('queued')
  })
})

describe('a delivered request (#1858)', () => {
  const shipped = (review?: 'accepted' | 'changes') =>
    businessColumn(
      { stage: 'released', column: columnOf('released') },
      { shipped: true, answered: false, requested: true, review },
    )
  const card = (over: Partial<BusinessCard>): BusinessCard => ({
    taskId: 1,
    repository: 'paulo/app',
    issueNumber: 7,
    opening: null,
    claim: null,
    url: 'https://github.com/paulo/app/issues/7',
    title: 'Export',
    column: 'queued',
    since: '2026-12-01T00:00:00Z',
    stalled: false,
    queuePosition: null,
    question: null,
    unpostedAnswer: null,
    versions: [],
    releaseCheck: null,
    mayTakeMoreRounds: false,
    priority: null,
    mine: false,
    ...over,
  })

  it('waits in to accept with no review, is accepted once accepted, and sent back for changes is in neither but inside its follow-up', () => {
    expect(shipped()).toBe('to_accept')
    expect(shipped('accepted')).toBe('accepted')
    const original = card({
      column: shipped('changes'),
      versions: ['v1.2.0'],
      review: { kind: 'changes', number: 9, url: 'https://github.com/Paulo/App/issues/9' },
    })
    const followUp = card({ taskId: null, issueNumber: 9, title: 'Changes to #7 (v1.2.0)' })
    const accepted = card({
      taskId: 3,
      issueNumber: 3,
      column: shipped('accepted'),
      review: { kind: 'accepted', actor: 'Alice', at: '2026-12-02T00:00:00Z' },
    })
    const cards = nestFollowUps([original, followUp, accepted])
    expect(cards.map((c) => c.issueNumber)).toEqual([9, 3])
    expect(cards.filter((c) => c.column === 'to_accept')).toEqual([])
    expect(cards.find((c) => c.column === 'accepted')?.issueNumber).toBe(3)
    expect(cards[0].followUpOf).toEqual({
      issueNumber: 7,
      title: 'Export',
      url: 'https://github.com/paulo/app/issues/7',
      versions: ['v1.2.0'],
      inProduction: false,
    })
  })

  it('is accepted when it ships with no request behind it, and a request waits in to accept until a review accepts it (#1980)', () => {
    const released = (requested: boolean, review?: 'accepted' | 'changes', shipped = true) =>
      businessColumn(
        { stage: 'released', column: columnOf('released') },
        { shipped, answered: false, requested, review },
      )
    expect(released(false)).toBe('accepted')
    expect(released(false, undefined, false)).toBe('ready')
    expect(released(true)).toBe('to_accept')
    expect(released(true, 'changes')).toBe('to_accept')
    expect(released(true, 'accepted')).toBe('accepted')
    // Nothing accepts a request by itself, however long it waits: only its column decides `notReviewedDays`.
    expect(notReviewedDays(released(true), '2026-01-01T00:00:00Z', Date.parse('2026-12-31'))).toBe(
      364,
    )
  })

  it('keeps a request sent back for changes in place when its follow-up is not on the board', () => {
    const original = card({
      column: 'to_accept',
      review: { kind: 'changes', number: 9, url: 'u' },
    })
    expect(nestFollowUps([original])).toEqual([original])
  })

  it('marks a request not reviewed only in to accept, after seven days, with its days', () => {
    const since = '2026-12-01T00:00:00Z'
    const t = Date.parse(since)
    expect(notReviewedDays('to_accept', since, t + UNREVIEWED_MS)).toBeNull()
    expect(notReviewedDays('to_accept', since, t + UNREVIEWED_MS + 1)).toBe(7)
    expect(notReviewedDays('to_accept', since, t + 20 * 86_400_000)).toBe(20)
    expect(notReviewedDays('accepted', since, t + 20 * 86_400_000)).toBeNull()
  })
})

const at2 = (stage: 'released' | 'waiting', facts: { shipped: boolean; answered: boolean }) =>
  businessColumn({ stage, column: columnOf(stage) }, { ...facts, requested: true })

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
          requested: true,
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
    expect(columnSince(shipped, 'to_accept', 'x')).toBe('2026-12-04T00:00:00Z')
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

  it('counts from cancellation even after a handoff and never marks it stalled', () => {
    const cancelled = e('cancelled', '05T00:00:00')
    const history = [...events, e('handoff', '02T00:00:00'), cancelled]
    expect(eventColumn(cancelled)).toBe('cancelled')
    const since = columnSince(history, 'cancelled', 'x')
    expect(since).toBe(cancelled.at)
    expect(stalled('cancelled', since, Date.parse(since) + 10 * STALLED_MS)).toBe(false)
  })

  it('counts a column no event gives from the latest fact, and from creation with no event', () => {
    const waiting = [...events, e('waiting', '05T00:00:00')]
    expect(columnSince(waiting, 'queued', 'x', '2026-12-05T03:00:00Z')).toBe('2026-12-05T03:00:00Z')
    expect(columnSince([], 'queued', '2026-11-30T00:00:00Z')).toBe('2026-11-30T00:00:00Z')
  })

  it('reads each event the way the card is read', () => {
    expect(eventColumn(e('done', '01T00:00:00', { unchanged: true }))).toBe('ready')
    expect(eventColumn(e('done', '01T00:00:00'))).toBe('being_built')
    expect(eventColumn(e('released', '01T00:00:00', { tag: 'v1' }))).toBe('to_accept')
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
