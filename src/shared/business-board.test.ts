import { describe, expect, it } from 'vitest'

import { TASK_STAGES } from '../server/db/schema'
import {
  BUSINESS_COLUMNS,
  businessColumn,
  columnSince,
  mayTakeMoreRounds,
  STAGE_COLUMN,
  STALLED_MS,
  stalled,
} from './business-board'
import { LANES, laneOf, type Lane } from './lanes'
import { columnOf, type Retryable } from './panel'

/** Every card the Engineering board can show: each stage, with each refinement its column reads. */
function everyCard() {
  const cards = []
  for (const stage of TASK_STAGES)
    for (const retryable of [null, 'quota'] as Retryable[])
      for (const resolved of [false, true])
        for (const integrated of [false, true])
          cards.push({ stage, column: columnOf(stage, retryable, { resolved, integrated }) })
  return cards
}

describe('the business column of a task', () => {
  it('has a column for every stage the factory records, so a new stage fails here until it gets one', () => {
    for (const stage of TASK_STAGES) expect(BUSINESS_COLUMNS, stage).toContain(STAGE_COLUMN[stage])
    expect(Object.keys(STAGE_COLUMN).sort()).toEqual([...TASK_STAGES].sort())
  })

  it('maps every stage and lane of the Engineering board to exactly one column', () => {
    const seen = new Map<Lane, Set<string>>(LANES.map((lane) => [lane, new Set()]))
    for (const card of everyCard()) {
      const column = businessColumn(card)
      expect(BUSINESS_COLUMNS, `${card.stage}/${card.column}`).toContain(column)
      seen.get(laneOf(card))!.add(column)
    }
    // Every lane is reached and lands in known columns; needs_you is split between an answer and a person.
    expect([...seen.get('needs_you')!].sort()).toEqual(['needs_answer', 'with_engineering'])
    expect([...seen.get('todo')!]).toEqual(['queued'])
    expect([...seen.get('building')!]).toEqual(['being_built'])
    expect([...seen.get('integrating')!]).toEqual(['being_built'])
    expect([...seen.get('awaiting_release')!]).toEqual(['ready'])
    expect([...seen.get('released')!].sort()).toEqual(['live', 'ready'])
    expect([...seen.get('cancelled')!]).toEqual(['with_engineering'])
  })

  it('names the columns the issue asks for', () => {
    const at = (stage: (typeof TASK_STAGES)[number], extra = {}) =>
      businessColumn({ stage, column: columnOf(stage, null, extra) })
    expect(at('waiting')).toBe('needs_answer')
    expect(at('intake')).toBe('queued')
    for (const stage of ['plan', 'build', 'verify', 'review', 'merge', 'pr'] as const)
      expect(at(stage)).toBe('being_built')
    expect(at('done', { integrated: false })).toBe('being_built')
    expect(at('handoff')).toBe('with_engineering')
    expect(at('failed')).toBe('with_engineering')
    expect(businessColumn({ stage: 'failed', column: columnOf('failed', 'environment') })).toBe(
      'queued',
    )
    expect(at('done', { integrated: true })).toBe('ready')
    expect(at('released')).toBe('live')
  })
})

describe('how long a card is in its column', () => {
  const events = [
    { stage: 'intake' as const, at: '2026-12-01T00:00:00Z' },
    { stage: 'plan' as const, at: '2026-12-01T01:00:00Z' },
    { stage: 'build' as const, at: '2026-12-01T02:00:00Z' },
    { stage: 'review' as const, at: '2026-12-01T03:00:00Z' },
  ]

  it('spans the stages of one column and starts again on a return', () => {
    expect(columnSince(events, 'being_built', 'x')).toBe('2026-12-01T01:00:00Z')
    const back = [
      ...events,
      { stage: 'waiting' as const, at: '2026-12-02T00:00:00Z' },
      { stage: 'intake' as const, at: '2026-12-03T00:00:00Z' },
      { stage: 'build' as const, at: '2026-12-03T01:00:00Z' },
    ]
    expect(columnSince(back, 'being_built', 'x')).toBe('2026-12-03T01:00:00Z')
  })

  it('counts from the last event when the column is not the last stage alone, and from creation with none', () => {
    const failed = [...events, { stage: 'failed' as const, at: '2026-12-04T00:00:00Z' }]
    expect(columnSince(failed, 'queued', 'x')).toBe('2026-12-04T00:00:00Z')
    expect(columnSince([], 'queued', '2026-11-30T00:00:00Z')).toBe('2026-11-30T00:00:00Z')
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

describe('the risk hint', () => {
  it('is given for bugs and performance work, not documentation or configuration', () => {
    expect(mayTakeMoreRounds(['bug'])).toBe(true)
    expect(mayTakeMoreRounds(['performance'])).toBe(true)
    expect(mayTakeMoreRounds(['documentation'])).toBe(false)
    expect(mayTakeMoreRounds(['configuration', 'feature'])).toBe(false)
  })
})
