import { describe, expect, it } from 'vitest'

import {
  CHECK_WORKERS,
  PROVIDER_REFUSED,
  stalledQueues,
  type QueueFacts,
  type QueueSurroundings,
} from './queue-stall'

const NOW = new Date('2026-11-19T15:00:00Z')
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000)
const STALL_MS = 60 * 60_000

const queue = (over: Partial<QueueFacts> = {}): QueueFacts => ({
  repository: 'getloopscale/loopzero',
  waiting: 58,
  held: 0,
  oldestTaskId: 1500,
  waitingSince: minutesAgo(70),
  lastStartedAt: minutesAgo(70),
  ...over,
})

const around = (over: Partial<QueueSurroundings> = {}): QueueSurroundings => ({
  lastStartedAnywhere: minutesAgo(1),
  stoppedLines: new Map(),
  providerPause: null,
  ...over,
})

describe('a repository whose queued runs nobody starts', () => {
  it('is a stalled queue once none started for longer than the limit', () => {
    const [found] = stalledQueues([queue()], around(), NOW, STALL_MS)

    expect(found).toMatchObject({
      key: 'stalled:queue:getloopscale/loopzero',
      kind: 'stalled',
      subject: 'queue',
      taskId: 1500,
      ref: 'getloopscale/loopzero',
    })
    expect(found.detail).toContain(
      '58 queued runs of getloopscale/loopzero, none started for 70 minutes',
    )
  })

  it('names the coordinator holding them for the fix of a failing test', () => {
    const [found] = stalledQueues([queue({ held: 58 })], around(), NOW, STALL_MS)

    expect(found.detail).toContain('the coordinator holds them until the fix of a failing test')
  })

  it('names the stopped line when one holds them', () => {
    const stoppedLines = new Map([
      ['getloopscale/loopzero', { surface: 'workspace -> develop', issueNumber: 2210 }],
    ])

    const [found] = stalledQueues([queue({ held: 58 })], around({ stoppedLines }), NOW, STALL_MS)

    expect(found.detail).toContain('the line is stopped (workspace -> develop, fix #2210)')
  })

  it('names the paused sandbox provider', () => {
    const providerPause = {
      until: minutesAgo(-5).toISOString(),
      since: minutesAgo(80).toISOString(),
      reason: '403: team is blocked: credit_exhausted',
    }

    const [found] = stalledQueues([queue()], around({ providerPause }), NOW, STALL_MS)

    expect(found.detail).toContain(
      'the sandbox provider refused for credit or spending (403: team is blocked: credit_exhausted)',
    )
  })

  it('does not name a pause of the sandbox provider that has ended', () => {
    const providerPause = {
      until: minutesAgo(60).toISOString(),
      since: minutesAgo(80).toISOString(),
      reason: '403: team is blocked: credit_exhausted',
    }

    const [found] = stalledQueues([queue()], around({ providerPause }), NOW, STALL_MS)

    expect(found.detail).toContain('the runners are busy with the runs of other repositories')
  })

  it('says no worker takes them when no run started anywhere', () => {
    const [found] = stalledQueues(
      [queue()],
      around({ lastStartedAnywhere: minutesAgo(90) }),
      NOW,
      STALL_MS,
    )

    expect(found.detail).toContain('no run started in any repository for 90 minutes')
  })

  it('says no worker takes them when the factory never started a run', () => {
    const [found] = stalledQueues(
      [queue({ lastStartedAt: null })],
      around({ lastStartedAnywhere: null }),
      NOW,
      STALL_MS,
    )

    expect(found.detail).toContain('no run started in any repository')
  })

  it('says the runners are busy elsewhere when other repositories keep starting runs', () => {
    const [found] = stalledQueues([queue()], around(), NOW, STALL_MS)

    expect(found.detail).toContain('the runners are busy with the runs of other repositories')
  })

  it('is not stalled while a run of the repository started within the limit', () => {
    expect(
      stalledQueues([queue({ lastStartedAt: minutesAgo(59) })], around(), NOW, STALL_MS),
    ).toEqual([])
  })

  it('is not stalled while its runs were queued within the limit', () => {
    expect(
      stalledQueues([queue({ waitingSince: minutesAgo(59) })], around(), NOW, STALL_MS),
    ).toEqual([])
  })

  it('is not stalled with nothing queued', () => {
    expect(stalledQueues([queue({ waiting: 0 })], around(), NOW, STALL_MS)).toEqual([])
  })

  it('speaks of one run in the singular', () => {
    const [found] = stalledQueues([queue({ waiting: 1 })], around(), NOW, STALL_MS)

    expect(found.detail).toContain('1 queued run of getloopscale/loopzero')
  })
})

describe('due runs no worker takes (#1253)', () => {
  const IDLE_MS = 15 * 60_000
  const quiet = (over: Partial<QueueFacts> = {}, aroundOver: Partial<QueueSurroundings> = {}) =>
    stalledQueues(
      [queue({ waiting: 1, waitingSince: minutesAgo(15), lastStartedAt: null, ...over })],
      around({ lastStartedAnywhere: minutesAgo(15), ...aroundOver }),
      NOW,
      STALL_MS,
      IDLE_MS,
    )

  it('is a stalled queue once they waited the idle limit with no run started anywhere', () => {
    const [found] = quiet()

    expect(found).toMatchObject({ key: 'stalled:queue:getloopscale/loopzero', taskId: 1500 })
    expect(found.detail).toContain(
      '1 queued run of getloopscale/loopzero, none started for 15 minutes',
    )
    expect(found.detail).toContain(
      `no run started in any repository for 15 minutes: ${CHECK_WORKERS}`,
    )
  })

  it('is one when the factory never started a run', () => {
    expect(quiet({}, { lastStartedAnywhere: null })[0].detail).toContain(CHECK_WORKERS)
  })

  it('is not one before the idle limit', () => {
    expect(quiet({ waitingSince: minutesAgo(14) })).toEqual([])
  })

  it('is not one while another repository started a run within the idle limit', () => {
    expect(quiet({}, { lastStartedAnywhere: minutesAgo(14) })).toEqual([])
  })

  it('is not one while the coordinator or a stopped line holds a run', () => {
    expect(quiet({ waiting: 2, held: 1 })).toEqual([])
  })

  it('is one when the pause of the sandbox provider has ended, since nothing holds the runs then', () => {
    const providerPause = {
      until: minutesAgo(20).toISOString(),
      since: minutesAgo(30).toISOString(),
      reason: '403: credit_exhausted',
    }
    const [found] = quiet({}, { providerPause })

    expect(found.detail).toContain(
      `no run started in any repository for 15 minutes: ${CHECK_WORKERS}`,
    )
    expect(found.detail).not.toContain('sandbox provider refused')
  })

  it('does not tell the owner to check the workers while the sandbox provider is paused', () => {
    const providerPause = {
      until: minutesAgo(-5).toISOString(),
      since: minutesAgo(10).toISOString(),
      reason: '403: credit_exhausted',
    }
    expect(quiet({}, { providerPause })).toEqual([])
  })
})

describe('runs the sandbox provider holds (#1356)', () => {
  const IDLE_MS = 15 * 60_000
  const pause = (sinceMinutes: number, untilMinutes = -5) => ({
    until: minutesAgo(untilMinutes).toISOString(),
    since: minutesAgo(sinceMinutes).toISOString(),
    reason: '403: team is blocked: credit_exhausted',
  })
  // Every run was queued again for after the pause, and the probe that entered `sandbox` a minute ago was refused.
  const deferredOnly = queue({
    waiting: 0,
    deferred: 29,
    waitingSince: minutesAgo(3),
    lastStartedAt: minutesAgo(1),
  })
  const held = (q: QueueFacts, providerPause: QueueSurroundings['providerPause']) =>
    stalledQueues([q], around({ providerPause }), NOW, STALL_MS, IDLE_MS)

  it('is a stalled queue once the provider refused for the idle limit, counting the runs queued again', () => {
    const [found] = held(deferredOnly, pause(20))

    expect(found).toMatchObject({ key: 'stalled:queue:getloopscale/loopzero', taskId: 1500 })
    expect(found.detail).toBe(
      `29 queued runs of getloopscale/loopzero wait for the sandbox provider, refused for 20 minutes: ${PROVIDER_REFUSED} (403: team is blocked: credit_exhausted); runs start again once it accepts`,
    )
    expect(found.detail).not.toContain(CHECK_WORKERS)
  })

  it('still holds them between the end of a pause and the probe that moves it, while runs wait for it', () => {
    const [found] = held(deferredOnly, pause(40, 1))

    expect(found.detail).toContain(PROVIDER_REFUSED)
  })

  it('is not one before the provider refused for the idle limit', () => {
    expect(held(deferredOnly, pause(14))).toEqual([])
  })

  it('is not one without a pause, however many runs are queued for later', () => {
    expect(held(deferredOnly, null)).toEqual([])
  })

  it('is not one for an ended pause that no run waits for', () => {
    const due = queue({ waiting: 1, waitingSince: minutesAgo(3), lastStartedAt: minutesAgo(1) })
    expect(held(due, pause(40, 1))).toEqual([])
  })

  it('leaves a hold of the coordinator or a stopped line to name itself', () => {
    expect(held({ ...deferredOnly, waiting: 1, held: 1 }, pause(20))).toEqual([])
  })

  it('speaks of one run in the singular', () => {
    const [found] = held({ ...deferredOnly, deferred: 1 }, pause(20))

    expect(found.detail).toContain('1 queued run of getloopscale/loopzero waits for')
  })
})
