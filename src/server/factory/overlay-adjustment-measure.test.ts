import { describe, expect, it } from 'vitest'

import {
  ADJUSTMENT_MEASURE,
  decideMeasure,
  sideOf,
  windowEnds,
  type TaskFacts,
} from './overlay-adjustment-measure'

const DAY = 86_400_000
const appliedAt = new Date('2026-12-10T12:00:00Z')
const ended = windowEnds(appliedAt)

const task = (offsetDays: number, over: Partial<TaskFacts> = {}): TaskFacts => ({
  createdAt: new Date(appliedAt.getTime() + offsetDays * DAY),
  finished: true,
  released: true,
  personDecided: false,
  sentBack: false,
  checksRed: false,
  costUsd: 2,
  ...over,
})

/** `n` tasks on one side of the application, the first `k` of them with `over`. */
const side = (n: number, before: boolean, k = 0, over: Partial<TaskFacts> = {}) =>
  Array.from({ length: n }, (_, i) =>
    task(before ? -1 - i * 0.5 : 0.5 + i * 0.5, i < k ? over : {}),
  )

describe('decideMeasure', () => {
  it('undoes an adjustment whose tasks are sent back more often once the window ends', () => {
    const tasks = [
      ...side(6, true, 1, { sentBack: true }),
      ...side(6, false, 4, { sentBack: true }),
    ]
    const decision = decideMeasure(tasks, appliedAt, ended)
    expect(decision.kind).toBe('undone')
    if (decision.kind !== 'undone') return
    expect(decision.measure.worse).toEqual(['sent_back'])
    expect(decision.reason).toContain('sent back went from 17% to 67%')
  })

  it('keeps an adjustment whose measure did not get worse', () => {
    const tasks = [
      ...side(6, true, 2, { sentBack: true, checksRed: true }),
      ...side(6, false, 1, { sentBack: true }),
    ]
    const decision = decideMeasure(tasks, appliedAt, ended)
    expect(decision.kind).toBe('kept')
    if (decision.kind !== 'kept') return
    expect(decision.measure.worse).toEqual([])
  })

  it('leaves an adjustment applied and says why when the window has too few tasks', () => {
    const tasks = [...side(6, true), ...side(2, false, 2, { sentBack: true })]
    const decision = decideMeasure(tasks, appliedAt, ended)
    expect(decision).toMatchObject({ kind: 'undecided' })
    if (decision.kind !== 'undecided') return
    expect(decision.reason).toContain('too few tasks')
    expect(decision.reason).toContain('2 finished after it')
  })

  it('decides nothing while the window is open, even when it is already worse', () => {
    const tasks = [...side(6, true), ...side(6, false, 6, { sentBack: true })]
    expect(decideMeasure(tasks, appliedAt, new Date(ended.getTime() - 1))).toEqual({
      kind: 'waiting',
    })
  })

  it('counts neither unfinished tasks nor tasks outside the window', () => {
    const tasks = [
      ...side(5, true),
      ...side(4, false),
      task(1, { finished: false, sentBack: true }),
      task(ADJUSTMENT_MEASURE.windowDays + 1, { sentBack: true }),
      task(-ADJUSTMENT_MEASURE.windowDays - 1, { sentBack: true }),
    ]
    const decision = decideMeasure(tasks, appliedAt, ended)
    expect(decision.kind).toBe('undecided')
  })

  it('reads each indicator in the direction it gets worse', () => {
    const fewerReleased = [...side(6, true), ...side(6, false, 3, { personDecided: true })]
    expect(decideMeasure(fewerReleased, appliedAt, ended)).toMatchObject({
      kind: 'undone',
      measure: { worse: ['released_without_person'] },
    })
    const redder = [...side(6, true), ...side(6, false, 2, { checksRed: true })]
    expect(decideMeasure(redder, appliedAt, ended)).toMatchObject({
      kind: 'undone',
      measure: { worse: ['checks_red'] },
    })
    const dearer = [...side(6, true), ...side(6, false, 6, { costUsd: 3 })]
    const decision = decideMeasure(dearer, appliedAt, ended)
    expect(decision).toMatchObject({ kind: 'undone', measure: { worse: ['cost_per_task'] } })
    expect(decision.kind === 'undone' && decision.reason).toContain('$2.00 to $3.00')
    const better = [
      ...side(6, true, 6, { sentBack: true, checksRed: true, costUsd: 5 }),
      ...side(6, false),
    ]
    expect(decideMeasure(better, appliedAt, ended).kind).toBe('kept')
  })
})

describe('sideOf', () => {
  it('leaves out an indicator with no value, and a cost no task recorded', () => {
    expect(sideOf([])).toEqual({ tasks: 0, values: {} })
    expect(sideOf([task(1, { costUsd: undefined })]).values.cost_per_task).toBeUndefined()
  })
})
