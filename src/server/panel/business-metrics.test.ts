import { describe, expect, it } from 'vitest'

import type { ColumnEvent } from '../../shared/business-board'
import {
  answeredByPerson,
  businessMetrics,
  planMetric,
  liveAt,
  personStepped,
  quantile,
  sentBack,
  waitingMs,
  type MetricTask,
} from './business-metrics'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.parse('2026-12-22T12:00:00Z')
/** A time `hours` after a start `days` before now. */
const at = (daysAgo: number, hours = 0) =>
  new Date(NOW - daysAgo * DAY + hours * HOUR).toISOString()

const event = (
  stage: ColumnEvent['stage'],
  when: string,
  detail: Record<string, unknown> | null = null,
): ColumnEvent => ({ stage, at: when, detail })
const shipped = (when: string) => event('released', when, { tag: 'v1.2.0' })

/** A request labelled `daysAgo` days ago that went live `hours` later, with the events between given. */
function liveTask(
  daysAgo: number,
  hours: number,
  between: ColumnEvent[] = [],
  over: Partial<MetricTask> = {},
): MetricTask {
  return {
    createdAt: at(daysAgo),
    events: [event('intake', at(daysAgo)), ...between, shipped(at(daysAgo, hours))],
    questions: [],
    costs: [],
    ...over,
  }
}

const measure = (tasks: MetricTask[], withCost = true, periodDays: 30 | 90 | 365 = 30) =>
  businessMetrics(tasks, { now: NOW, periodDays, withCost })

it('counts silence only after seven days and never accepts it', () => {
  expect(
    measure([
      liveTask(7, 0),
      liveTask(7, 1),
      liveTask(9, 1, [], { review: 'changes' }),
      liveTask(1, 1, [], { review: 'accepted' }),
    ]).reviews,
  ).toEqual({ accepted: 1, changes: 1, unreviewed: 1 })
})

describe('request to live', () => {
  it('is the median and 90th percentile from the label to the release that shipped', () => {
    const tasks = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((h) => liveTask(10, h))
    const metrics = measure(tasks)
    expect(metrics.live).toBe(10)
    expect(metrics.requestToLive).toEqual({ medianMs: 5.5 * HOUR, p90Ms: 9.1 * HOUR })
  })

  it('leaves out a task that never reached a shipped release and counts it as open', () => {
    const neverReleased: MetricTask = {
      createdAt: at(3),
      events: [event('intake', at(3)), event('build', at(3, 1)), event('done', at(3, 2))],
      questions: [],
    }
    const failedPublication: MetricTask = {
      createdAt: at(4),
      events: [
        event('intake', at(4)),
        event('released', at(4, 5), { tag: 'v1.0.0', releaseError: 'the workflow failed' }),
      ],
      questions: [],
    }
    const metrics = measure([liveTask(5, 2), neverReleased, failedPublication])
    expect(liveAt(failedPublication)).toBeNull()
    expect(metrics.live).toBe(1)
    expect(metrics.open).toBe(2)
    expect(metrics.requestToLive).toEqual({ medianMs: 2 * HOUR, p90Ms: 2 * HOUR })
  })

  it('counts a request live in the period it shipped in, and open only when labelled in it', () => {
    const shippedLongAgo = liveTask(60, 4)
    const labelledLongAgo: MetricTask = {
      createdAt: at(60),
      events: [event('intake', at(60))],
      questions: [],
    }
    const labelledBeforeShippedIn = liveTask(40, 30 * 24)
    expect(measure([shippedLongAgo, labelledLongAgo, labelledBeforeShippedIn])).toMatchObject({
      live: 1,
      open: 0,
    })
    expect(measure([shippedLongAgo, labelledLongAgo], true, 90)).toMatchObject({
      live: 1,
      open: 1,
    })
  })

  it('starts at the first intake, whatever came before it', () => {
    const t: MetricTask = {
      createdAt: at(9),
      events: [
        event('cancelled', at(9)),
        event('intake', at(5)),
        event('intake', at(5, 4), { decision: 'retry' }),
        shipped(at(5, 10)),
      ],
      questions: [],
    }
    expect(measure([t]).requestToLive).toEqual({ medianMs: 10 * HOUR, p90Ms: 10 * HOUR })
  })

  it('counts a request the factory has not taken yet as open in the period it was made in', () => {
    const waitingForDelivery: MetricTask = { createdAt: at(1), events: [], questions: [] }
    const madeLongAgo: MetricTask = { createdAt: at(60), events: [], questions: [] }
    expect(measure([waitingForDelivery, madeLongAgo])).toMatchObject({ live: 0, open: 1 })
  })

  it('says there is no data rather than zero when nothing went live in the period', () => {
    const open: MetricTask = { createdAt: at(1), events: [event('intake', at(1))], questions: [] }
    expect(measure([open])).toEqual({
      periodDays: 30,
      live: 0,
      open: 1,
      requestToLive: null,
      waitingOnBusiness: null,
      liveWithoutPerson: null,
      sentBack: null,
      reviews: { accepted: 0, changes: 0, unreviewed: 0 },
      costPerRequest: null,
    })
    expect(measure([]).requestToLive).toBeNull()
  })
})

describe('waiting on the business', () => {
  it('adds each wait until its answer or the next stage, whichever comes first', () => {
    const t = liveTask(
      10,
      20,
      [
        event('build', at(10, 1)),
        // Asked at hour 2, answered at hour 5; the worker resumed at hour 6.
        event('waiting', at(10, 2)),
        event('build', at(10, 6)),
        // A second wait, ended by the next stage with no answer recorded.
        event('waiting', at(10, 8)),
        event('intake', at(10, 11)),
      ],
      {
        questions: [
          { askedAt: at(10, 2), answeredAt: at(10, 5), answeredBy: 'alice' },
          { askedAt: at(10, 8), answeredAt: null, answeredBy: null },
        ],
      },
    )
    expect(waitingMs(t, liveAt(t)!)).toBe(6 * HOUR)
    const metrics = measure([t, liveTask(10, 10)])
    // One waited 6 hours, the other never: median 3, share 6 of 30 hours.
    expect(metrics.waitingOnBusiness).toEqual({ medianMs: 3 * HOUR, share: 6 / 30 })
  })

  it('does not stop a wait at an answer given before it started', () => {
    const t = liveTask(10, 10, [event('waiting', at(10, 2)), event('build', at(10, 4))], {
      questions: [{ askedAt: at(10, 0), answeredAt: at(10, 1), answeredBy: 'alice' }],
    })
    expect(waitingMs(t, liveAt(t)!)).toBe(2 * HOUR)
  })
})

describe('live without a person', () => {
  it('does not count an answer only the coordinator gave as a person stepping in', () => {
    const answeredBy = (by: string) =>
      liveTask(5, 6, [event('waiting', at(5, 1)), event('build', at(5, 2))], {
        questions: [{ askedAt: at(5, 1), answeredAt: at(5, 2), answeredBy: by }],
      })
    const coordinator = answeredBy('loopfactory[bot]')
    const human = answeredBy('alice')
    const mixed = answeredBy('loopfactory[bot], alice')
    const board = answeredBy('person:1, on the business board')
    expect(answeredByPerson('loopfactory[bot]')).toBe(false)
    expect(answeredByPerson(null)).toBe(false)
    expect(personStepped(coordinator, NOW)).toBe(false)
    expect(personStepped(human, NOW)).toBe(true)
    expect(personStepped(mixed, NOW)).toBe(true)
    expect(personStepped(board, NOW)).toBe(true)
    expect(measure([coordinator, human, mixed, board]).liveWithoutPerson).toBe(0.25)
  })

  it('is the share of live requests with no handoff and no answer from a person', () => {
    const alone = liveTask(5, 3)
    const handedOver = liveTask(5, 6, [event('handoff', at(5, 2)), event('intake', at(5, 4))])
    const answered = liveTask(5, 6, [event('waiting', at(5, 1)), event('build', at(5, 2))], {
      questions: [{ askedAt: at(5, 1), answeredAt: at(5, 2), answeredBy: 'alice' }],
    })
    const asked = liveTask(5, 6, [], {
      questions: [{ askedAt: at(5, 1), answeredAt: null, answeredBy: null }],
    })
    expect(personStepped(alone, NOW)).toBe(false)
    expect(personStepped(handedOver, NOW)).toBe(true)
    expect(personStepped(answered, NOW)).toBe(true)
    expect(measure([alone, handedOver, answered, asked]).liveWithoutPerson).toBe(0.5)
  })
})

describe('sent back', () => {
  it('is the share of live requests a person asked changes of, never the factory', () => {
    const asked = liveTask(5, 6, [
      event('handoff', at(5, 1)),
      event('intake', at(5, 2), { decision: 'request_changes', note: 'bigger button' }),
    ])
    const automatic = liveTask(5, 6, [
      event('intake', at(5, 2), { decision: 'request_changes', note: 'x', automatic: true }),
    ])
    const retried = liveTask(5, 6, [event('intake', at(5, 2), { decision: 'retry' })])
    expect(sentBack(asked, NOW)).toBe(true)
    expect(sentBack(automatic, NOW)).toBe(false)
    expect(measure([asked, automatic, retried, liveTask(5, 1)]).sentBack).toBe(0.25)
  })

  it('leaves out a send-back withdrawn before its run, but not another that stood', () => {
    const handoff = event('handoff', at(5, 1))
    const withdrawn = event('intake', at(5, 2), {
      decision: 'request_changes',
      note: 'bigger button',
      decisionId: 1,
      withdrawn: true,
    })
    // withdrawSendBack writes the stage the send-back left again, with its time.
    const restored = event('handoff', at(5, 1), { withdrawnDecisionId: 2 })
    const onlyWithdrawn = liveTask(5, 6, [handoff, withdrawn, restored])
    const another = liveTask(5, 6, [
      handoff,
      withdrawn,
      restored,
      event('intake', at(5, 3), { decision: 'request_changes', note: 'red', decisionId: 3 }),
    ])
    expect(sentBack(onlyWithdrawn, NOW)).toBe(false)
    expect(sentBack(another, NOW)).toBe(true)
    expect(measure([onlyWithdrawn, another]).sentBack).toBe(0.5)
  })
})

describe('cost per request', () => {
  it('is the mean of the sum of each live request’s agent passes', () => {
    const metrics = measure([
      liveTask(5, 2, [], { costs: [1, 2] }),
      liveTask(5, 2, [], { costs: [5] }),
      // Not live: its cost is not a request's cost to live.
      { createdAt: at(1), events: [event('intake', at(1))], questions: [], costs: [100] },
    ])
    expect(metrics.costPerRequest).toEqual({ meanUsd: 4, incomplete: false })
  })

  it('is marked incomplete when a pass reported no cost, and no data when none did', () => {
    expect(
      measure([liveTask(5, 2, [], { costs: [2, null] }), liveTask(5, 2, [], { costs: [4] })])
        .costPerRequest,
    ).toEqual({ meanUsd: 3, incomplete: true })
    expect(measure([liveTask(5, 2, [], { costs: [null] })]).costPerRequest).toBeNull()
  })

  it('is not measured at all for a viewer who may not see cost', () => {
    const metrics = measure([liveTask(5, 2, [], { costs: [3] })], false)
    expect('costPerRequest' in metrics).toBe(false)
  })
})

describe('quantile', () => {
  it('interpolates between the nearest ranks', () => {
    expect(quantile([4], 0.9)).toBe(4)
    expect(quantile([1, 2, 3], 0.5)).toBe(2)
    expect(quantile([1, 3], 0.5)).toBe(2)
  })
})

it('counts one request from submission through the last shipment with all recorded costs', () => {
  const steps = [liveTask(4, 1, [], { costs: [1] }), liveTask(2, 12, [], { costs: [2, 3] })]
  const group = planMetric(at(5), steps, { column: 'to_accept', since: at(2, 12) }, 0.5)
  expect(measure([group])).toMatchObject({
    live: 1,
    open: 0,
    requestToLive: { medianMs: 84 * HOUR },
    costPerRequest: { meanUsd: 6.5 },
  })
  expect(measure([group], false)).not.toHaveProperty('costPerRequest')
  expect(measure([planMetric(at(5), steps, { column: 'queued', since: at(2) })])).toMatchObject({
    live: 0,
    open: 1,
    requestToLive: null,
  })
})
