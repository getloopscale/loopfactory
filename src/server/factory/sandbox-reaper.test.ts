import { describe, expect, it } from 'vitest'

import type { ListedSandbox } from './sandbox'
import {
  atWork,
  FACTORY_APP,
  instanceOf,
  metadataFor,
  reapable,
  SANDBOX_GRACE_MS,
  type LeaseFact,
  type ReaperFacts,
} from './sandbox-reaper'

// The windows as the issue states them, written out so a change to the constants fails here.
const GRACE_MS = 10 * 60_000
const QUIET_MS = 2 * 60_000
const NOW = new Date('2026-11-16T18:00:00Z')
const ago = (ms: number) => new Date(NOW.getTime() - ms)
const sbx = (id: string, metadata: Record<string, string>, age = 60_000): ListedSandbox => ({
  id,
  startedAt: ago(age),
  metadata,
})
const lease = (over: Partial<LeaseFact> = {}): LeaseFact => ({
  host: 'here',
  pid: 42,
  beatAt: ago(10_000),
  staleSeenAt: null,
  process: 'alive',
  ...over,
})
const facts = (over: Partial<ReaperFacts> = {}): ReaperFacts => ({
  now: NOW,
  graceMs: SANDBOX_GRACE_MS,
  tasks: new Map(),
  codeSessions: new Map(),
  terminals: new Map(),
  leases: new Map([['live', lease()]]),
  instance: 'production',
  ...over,
})
const made = (owner: Parameters<typeof metadataFor>[0], leaseId = 'live', host = 'here') =>
  metadataFor(owner, { host, lease: leaseId })
const task = (taskId: number, run: string, leaseId = 'live') =>
  made({ owner: 'task', taskId, run }, leaseId)
const killed = (listing: ListedSandbox[], f: ReaperFacts) =>
  reapable(listing, f).kill.map((k) => k.id)

describe('metadataFor', () => {
  it('marks the sandbox as the factory, and names the owner, the host and the process lease, as strings', () => {
    expect(metadataFor({ owner: 'task', taskId: 4, run: 'r' }, { host: 'h', lease: 'l' })).toEqual({
      app: FACTORY_APP,
      owner: 'task',
      taskId: '4',
      run: 'r',
      host: 'h',
      lease: 'l',
      instance: 'production',
    })
    expect(metadataFor(undefined, { host: 'h', lease: 'l' })).toEqual({})
  })
})

describe('code workspaces', () => {
  const code = (sessionId: string) => made({ owner: 'code', sessionId })
  it('kills one whose session ended or is gone, and keeps one whose session lives', () => {
    const f = facts({
      codeSessions: new Map([
        ['a', { state: 'ended' }],
        ['b', { state: 'idle' }],
      ]),
    })
    const listing = [sbx('s-a', code('a')), sbx('s-b', code('b')), sbx('s-c', code('c'))]
    expect(killed(listing, f)).toEqual(['s-a', 's-c'])
  })

  it('keeps one whose session lives after the worker that made it exited, and suspects no lease for it', () => {
    const f = facts({
      codeSessions: new Map([
        ['idle', { state: 'idle' }],
        ['waiting', { state: 'waiting_input' }],
        ['ended', { state: 'ended' }],
      ]),
      leases: new Map([
        ['gone', lease({ process: 'gone' })],
        ['quiet', lease({ process: 'unknown', beatAt: ago(QUIET_MS + 1) })],
      ]),
    })
    const listing = [
      sbx('s-idle', made({ owner: 'code', sessionId: 'idle' }, 'gone')),
      sbx('s-waiting', made({ owner: 'code', sessionId: 'waiting' }, 'quiet')),
      sbx('s-unrecorded', made({ owner: 'code', sessionId: 'idle' }, 'never')),
      sbx('s-ended', made({ owner: 'code', sessionId: 'ended' }, 'gone')),
    ]
    expect(reapable(listing, f)).toEqual({
      kill: [{ id: 's-ended', reason: 'code session ended has ended' }],
      suspect: [],
    })
    expect(atWork(listing, f)).toBe(3)
  })
})

describe('terminals of a stopped task', () => {
  const tasks = new Map([
    [7, { stage: 'done', run: 'a' }],
    [8, { stage: 'failed', run: null }],
  ])

  it('keeps the sandbox of an open terminal session of a done task, and kills it once the session is closed', () => {
    const listing = [sbx('term', task(7, 'terminal-2'))]
    const open = facts({ tasks, terminals: new Map([[2, { taskId: 7, closed: false }]]) })
    expect(reapable(listing, open)).toEqual({ kill: [], suspect: [] })
    expect(atWork(listing, open)).toBe(1)

    const closed = facts({ tasks, terminals: new Map([[2, { taskId: 7, closed: true }]]) })
    expect(reapable(listing, closed).kill).toEqual([
      { id: 'term', reason: 'terminal session 2 of task 7 is closed' },
    ])
  })

  it('kills one whose session row does not exist or belongs to another task', () => {
    const f = facts({ tasks, terminals: new Map([[3, { taskId: 8, closed: false }]]) })
    const listing = [sbx('missing', task(7, 'terminal-2')), sbx('other', task(7, 'terminal-3'))]
    expect(reapable(listing, f).kill).toEqual([
      { id: 'missing', reason: 'terminal session 2 of task 7 does not exist' },
      { id: 'other', reason: 'terminal session 3 of task 7 does not exist' },
    ])
  })

  it('still judges the lease of the process that opened an open terminal', () => {
    const f = facts({
      tasks,
      terminals: new Map([[2, { taskId: 7, closed: false }]]),
      leases: new Map([['dead', lease({ process: 'gone' })]]),
    })
    expect(killed([sbx('term', task(7, 'terminal-2', 'dead'))], f)).toEqual(['term'])
  })

  it('keeps the rule for any other run of a stopped task', () => {
    const f = facts({ tasks, terminals: new Map([[2, { taskId: 7, closed: false }]]) })
    expect(reapable([sbx('run', task(7, 'a')), sbx('odd', task(7, 'terminal-x'))], f).kill).toEqual(
      [
        { id: 'run', reason: 'task 7 is in done, which holds no sandbox' },
        { id: 'odd', reason: 'task 7 is in done, which holds no sandbox' },
      ],
    )
  })
})

describe('reapable', () => {
  it('kills the sandbox of a finished task and one with no metadata past the grace, and keeps a running task', () => {
    const listing = [
      sbx('done', task(1, 'a')),
      sbx('running', task(2, 'b')),
      sbx('orphan', {}, GRACE_MS + 1),
      sbx('young', {}, GRACE_MS),
    ]
    const tasks = new Map([
      [1, { stage: 'done', run: 'a' }],
      [2, { stage: 'build', run: 'b' }],
    ])
    const plan = reapable(listing, facts({ tasks }))
    expect(plan.kill).toEqual([
      { id: 'done', reason: 'task 1 is in done, which holds no sandbox' },
      { id: 'orphan', reason: 'no metadata and older than 10 minutes' },
    ])
    expect(plan.suspect).toEqual([])
  })

  it('kills a task sandbox whose run is not the one the task names, or whose task is gone', () => {
    const tasks = new Map([[1, { stage: 'build', run: 'new' }]])
    const plan = reapable([sbx('old', task(1, 'old')), sbx('gone', task(9, 'x'))], facts({ tasks }))
    expect(plan.kill).toEqual([
      { id: 'old', reason: 'task 1 is on another run than old' },
      { id: 'gone', reason: 'task 9 does not exist' },
    ])
  })

  it('keeps every stage in which a run holds its sandbox', () => {
    const stages = ['sandbox', 'plan', 'build', 'push', 'verify', 'review', 'pr']
    const tasks = new Map(stages.map((stage, i) => [i, { stage, run: 'r' }]))
    expect(
      killed(
        stages.map((_, i) => sbx(`t${i}`, task(i, 'r'))),
        facts({ tasks }),
      ),
    ).toEqual([])
  })

  describe('another application on the same account', () => {
    it('keeps a sandbox whose metadata the factory did not write, however old and whatever it names', () => {
      const old = GRACE_MS * 6
      const listing = [
        sbx('theirs', { team: 'search', job: '7' }, old),
        sbx('same-words', { owner: 'eval', caseId: 'c', runId: 'r', lease: 'unknown' }, old),
        sbx('their-task', { owner: 'task', taskId: '1', run: 'x', lease: 'live' }, old),
        sbx('other-app', { app: 'someone-else', owner: 'eval', lease: 'unknown' }, old),
      ]
      expect(reapable(listing, facts())).toEqual({ kill: [], suspect: [] })
    })

    it('counts none of them as the factory at work', () => {
      expect(atWork([sbx('theirs', { owner: 'eval', lease: 'live' })], facts())).toBe(0)
    })
  })

  describe('another instance of the factory on the same account', () => {
    // Staging and production share one E2B account; each knows only its own tasks and leases.
    const staging = (m: Record<string, string>) => ({ ...m, instance: 'staging' })

    it('keeps a sandbox another instance made, whatever its task, run or lease say here', () => {
      const listing = [
        sbx('their-task', staging(task(2843, 'r', 'nobody-here'))),
        sbx('their-eval', staging(made({ owner: 'eval', caseId: 'c', runId: 'r' }, 'nobody-here'))),
        sbx('their-code', staging(made({ owner: 'code', sessionId: 's' }, 'nobody-here'))),
      ]
      expect(reapable(listing, facts())).toEqual({ kill: [], suspect: [] })
      expect(atWork(listing, facts())).toBe(3)
    })

    it('reads a sandbox made before instances were recorded as production', () => {
      const old = Object.fromEntries(
        Object.entries(task(9, 'r', 'nobody-here')).filter(([key]) => key !== 'instance'),
      )
      expect(killed([sbx('old', old)], facts())).toEqual(['old'])
      expect(killed([sbx('old', old)], facts({ instance: 'staging' }))).toEqual([])
    })

    it("still stops its own instance's sandbox whose task is gone", () => {
      const mine = staging(task(1, 'r'))
      expect(killed([sbx('mine', mine)], facts({ instance: 'staging' }))).toEqual(['mine'])
    })
  })

  describe('instanceOf', () => {
    it('is production unless FACTORY_INSTANCE names another', () => {
      expect(instanceOf({})).toBe('production')
      expect(instanceOf({ FACTORY_INSTANCE: ' ' })).toBe('production')
      expect(instanceOf({ FACTORY_INSTANCE: 'staging' })).toBe('staging')
    })
  })

  describe('a process that died', () => {
    it('is told by its exit, not by its last beat: a fresh lease of a process gone is dead', () => {
      const leases = new Map([['dead', lease({ beatAt: ago(1000), process: 'gone' })]])
      const plan = reapable(
        [sbx('eval', made({ owner: 'eval', caseId: 'c', runId: 'r' }, 'dead'))],
        facts({ leases }),
      )
      expect(plan.kill).toEqual([
        { id: 'eval', reason: 'eval process 42 on here exited (lease dead)' },
      ])
    })

    it('kills a task sandbox still in build when the worker running it exited', () => {
      const tasks = new Map([[1, { stage: 'build', run: 'a' }]])
      const leases = new Map([['worker', lease({ process: 'gone' })]])
      expect(killed([sbx('t', task(1, 'a', 'worker'))], facts({ tasks, leases }))).toEqual(['t'])
    })

    it('kills a factory sandbox whose lease is not recorded, or that names none', () => {
      const plan = reapable(
        [
          sbx('unknown', made({ owner: 'plan', planId: 1 }, 'never-registered')),
          sbx('none', { app: FACTORY_APP, owner: 'prove-checks', repository: 'a/b' }),
        ],
        facts(),
      )
      expect(plan.kill).toEqual([
        { id: 'unknown', reason: 'plan process on here holds no recorded lease never-registered' },
        {
          id: 'none',
          reason: 'prove-checks process on an unknown host holds no recorded lease (none named)',
        },
      ])
    })
  })

  describe('heartbeats missed while the process lives', () => {
    const stale = ago(QUIET_MS + 1)
    const evalOf = (leaseId: string) =>
      sbx(leaseId, made({ owner: 'eval', caseId: 'c', runId: 'r' }, leaseId))

    it('keeps the sandboxes of a process seen alive on this host, however long it has not beaten', () => {
      const leases = new Map([['local', lease({ beatAt: ago(60 * 60_000), process: 'alive' })]])
      expect(reapable([evalOf('local')], facts({ leases }))).toEqual({ kill: [], suspect: [] })
    })

    it('keeps a fresh lease of a process on another host', () => {
      const leases = new Map([['remote', lease({ beatAt: ago(QUIET_MS), process: 'unknown' })]])
      expect(reapable([evalOf('remote')], facts({ leases }))).toEqual({ kill: [], suspect: [] })
    })

    it('only suspects a quiet lease of another host the first time, so a beat after an outage saves it', () => {
      const leases = new Map([
        ['remote', lease({ beatAt: stale, process: 'unknown' })],
        ['other', lease({ beatAt: stale, process: 'unknown' })],
      ])
      const twice = [
        evalOf('remote'),
        sbx('again', made({ owner: 'eval', caseId: 'd', runId: 'r' }, 'remote')),
        evalOf('other'),
      ]
      expect(reapable(twice, facts({ leases }))).toEqual({
        kill: [],
        suspect: [
          { lease: 'remote', beatAt: stale },
          { lease: 'other', beatAt: stale },
        ],
      })
    })

    it('keeps it while the suspicion is younger than the lease window', () => {
      const seen = ago(QUIET_MS - 1)
      const leases = new Map([
        ['remote', lease({ beatAt: stale, staleSeenAt: seen, process: 'unknown' })],
      ])
      expect(reapable([evalOf('remote')], facts({ leases }))).toEqual({ kill: [], suspect: [] })
    })

    it('kills it once it stayed quiet for a whole lease window after a pass suspected it', () => {
      const seen = ago(QUIET_MS)
      const leases = new Map([
        ['remote', lease({ beatAt: stale, staleSeenAt: seen, process: 'unknown' })],
      ])
      expect(reapable([evalOf('remote')], facts({ leases })).kill).toEqual([
        {
          id: 'remote',
          reason: `eval process 42 on here has not renewed lease remote since ${stale.toISOString()}`,
        },
      ])
    })
  })

  it('counts a sandbox whose lease is only suspected as at work', () => {
    const leases = new Map([['remote', lease({ beatAt: ago(QUIET_MS + 1), process: 'unknown' })]])
    const listing = [sbx('s', made({ owner: 'eval', caseId: 'c', runId: 'r' }, 'remote'))]
    expect(atWork(listing, facts({ leases }))).toBe(1)
  })

  it('counts the sandboxes of the factory with an owner at work', () => {
    const tasks = new Map([[2, { stage: 'verify', run: 'b' }]])
    const listing = [sbx('running', task(2, 'b')), sbx('none', {}), sbx('done', task(3, 'c'))]
    expect(atWork(listing, facts({ tasks }))).toBe(1)
  })
})
