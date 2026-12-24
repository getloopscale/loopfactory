import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { repository, review, task } from '../db/schema'
import { issueTextHash } from '../factory/issue-trust'

import { coordinate, recordedNow, type CoordinatorDeps } from './coordinate'
import type { RecordedAction } from './decide'
import type { TaskException } from './exceptions'

/** The `coordinator_action` rows of the passes below, as `record` in `apply.ts` inserts them. */
const rows: (RecordedAction & { taskId: number })[] = []

const calls = vi.hoisted(() => [] as string[])
/** Whether the read of the exceptions fails, as the holds of a pass need it to. */
const read = vi.hoisted(() => ({ fails: true }))
vi.mock('./queue-hold', () => ({
  maintainHolds: vi.fn(async () => {
    calls.push('maintainHolds')
    return []
  }),
}))
vi.mock('./exception-facts', () => ({
  readExceptionFacts: vi.fn(async () => {
    calls.push('readExceptionFacts')
    if (read.fails) throw new Error('connection reset')
    return [{}]
  }),
  readRecordedActions: vi.fn(
    async (_db: unknown, ids: number[]) =>
      new Map(
        ids.map((id) => [
          id,
          rows.filter((r) => r.taskId === id).map(({ taskId: _, ...row }) => row),
        ]),
      ),
  ),
}))
const recognised = vi.hoisted(() => ({
  exceptions: [] as { taskId: number; kind: string; head: string; evidence: string }[],
}))
vi.mock('./exceptions', () => ({
  recognise: (): TaskException[] =>
    recognised.exceptions.length > 0
      ? (recognised.exceptions as TaskException[])
      : [
          {
            taskId: 7,
            kind: 'security',
            head: 'abc1234@3',
            evidence: 'the audit of workspace is red',
          },
        ],
}))
vi.mock('./release-facts', () => ({ readReleaseFacts: async () => [] }))
vi.mock('./queue-facts', () => ({
  readQueueFacts: async () => [],
  readCurrentReasons: async () => new Map(),
}))
vi.mock('../line/incident', () => ({ holdingLines: async () => new Map() }))
vi.mock('../db', () => ({ getDb: () => ({}) }))
vi.mock('../panel/deps', () => ({
  actionDeps: () => {
    throw new Error('no GitHub App configured')
  },
}))
afterEach(() => {
  recognised.exceptions = []
  calls.length = 0
  read.fails = true
  vi.unstubAllEnvs()
})

const exception = { taskId: 1, kind: 'failure', head: 'abc@9', evidence: 'e' } as TaskException
const at = new Date('2026-11-29T00:00:00Z')

describe('recordedNow', () => {
  it('keeps that the unblocker proposed the action, so the same pass counts it', () => {
    expect(
      recordedNow(exception, { action: 'send_back', reason: 'r', by: 'unblocker' }, 'applied', at),
    ).toEqual({
      exceptionKind: 'failure',
      headSha: 'abc@9',
      action: 'send_back',
      outcome: 'applied',
      at,
      by: 'unblocker',
    })
  })

  it('records no origin for a decision of the coordinator', () => {
    expect(
      recordedNow(exception, { action: 'escalate', reason: 'r' }, 'applied', at),
    ).not.toHaveProperty('by')
  })
})

describe('a security exception that waits for a fix upstream, over several passes', () => {
  beforeEach(() => {
    rows.length = 0
    read.fails = false
  })

  /** A database that answers the task's repository and keeps what is inserted. */
  const db = {
    select: () => ({
      from: () => ({ where: async () => [{ id: 7, repository: 'getloopscale/loopfactory' }] }),
    }),
    insert: () => ({
      values: (row: RecordedAction & { taskId: number }) => ({
        onConflictDoNothing: async () => {
          rows.push(row)
        },
      }),
    }),
  }

  it('asks the judge once and records one action in three passes', async () => {
    const judge = vi.fn(async () => ({
      response:
        '{"action":"wait_upstream","advisory":"GHSA-fc5q-39xc-vjpf","tracked":"https://t/1","reason":"no fix yet"}',
      cost: 0.01,
    }))
    const deps = { db, judge, now: () => at } as unknown as CoordinatorDeps
    const passes = []
    for (let pass = 0; pass < 3; pass++) passes.push(await coordinate(deps, 'auto'))
    expect(judge).toHaveBeenCalledTimes(1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      exceptionKind: 'security',
      action: 'wait',
      outcome: 'deferred',
    })
    expect(passes.map((p) => p.deferred)).toEqual([1, 0, 0])
  })
})

describe('the holds of a pass', () => {
  // The cron module pulls in most of the server, so its first import can take seconds on a loaded host. Imported
  // inside a case, it timed the case out, and that case's handler then ran during the next one, which saw
  // `maintainHolds` twice (#1105). It is imported once here, and each case starts with no calls.
  let handler: () => Promise<unknown>
  beforeAll(async () => {
    const cron = (await import('../crons/coordinate')).default
    handler = (cron as unknown as { handler: () => Promise<unknown> }).handler
  }, 60_000)
  beforeEach(() => {
    calls.length = 0
  })

  it('are kept before the exceptions are read, so a failed read does not keep them', async () => {
    await expect(coordinate({ db: {} } as CoordinatorDeps, 'auto')).rejects.toThrow(
      'connection reset',
    )
    expect(calls).toEqual(['maintainHolds', 'readExceptionFacts'])
  })

  it('are kept with the coordinator off, and nothing else is read', async () => {
    await coordinate({ db: {} } as CoordinatorDeps, 'off')
    expect(calls).toEqual(['maintainHolds'])
  })

  it.each(['off', 'auto'])(
    'are kept by the cron with the mode %s, even without a configuration',
    async (mode) => {
      vi.stubEnv('FACTORY_COORDINATOR_MODE', mode)
      vi.stubEnv('FACTORY_REVIEW_PATTERN_MODE', 'off')
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await handler()
      expect(calls).toEqual(['maintainHolds'])
    },
  )
})

describe('a review plateau whose rounds keep finding one defect class (#1354)', () => {
  beforeEach(() => {
    rows.length = 0
    read.fails = false
    recognised.exceptions = [
      { taskId: 7, kind: 'review_plateau', head: 'abc1234@3', evidence: 'after 4 attempts' },
    ]
  })

  const rounds = [1, 2, 3].map((n) => ({
    round: n,
    sha: `sha${n}`,
    verdict: 'changes',
    summary: 's',
    findings: [{ severity: 'major', issue: `the parser misreads prose ${n}` }],
  }))
  const rowsOf = (table: unknown) =>
    table === task
      ? [
          {
            id: 7,
            repository: 'o/r',
            issueNumber: 5,
            headSha: 'abc1234',
            stage: 'handoff',
            issueTextHash: issueTextHash('T', 'Parse the verdict.'),
          },
        ]
      : table === review
        ? rounds
        : table === repository
          ? [{ baseBranch: 'workspace' }]
          : []
  const chain = (rows: unknown[]): unknown =>
    new Proxy(
      {},
      {
        get: (_, key) =>
          key === 'then' ? (done: (v: unknown) => void) => done(rows) : () => chain(rows),
      },
    )
  const db = {
    select: () => ({ from: (t: unknown) => chain(rowsOf(t)) }),
    update: () => chain([{ id: 7 }]),
    insert: () => ({
      values: (row: RecordedAction & { taskId: number }) => ({
        onConflictDoNothing: async () => {
          rows.push(row)
        },
      }),
    }),
  }
  const draft = {
    defect: 'the parser misreads prose',
    input: 'unstructured',
    signal: 'declared_field',
    remove: ['the heuristic parser'],
    rule: 'a fenced verdict block parsed with JSON.parse',
    acceptance: ['The verdict is a fenced block.'],
    tests: ['a block among prose is read whole'],
    note: 'Remove the heuristic.',
    files: ['src/server/factory/verdict.ts'],
  }
  const depsWith = (sameDefect: string, compare = true, redesign: object = draft) => {
    const sameDefectJudge = vi.fn(async () => ({ response: sameDefect, cost: 0.01 }))
    const drafter = vi.fn(async () => ({
      response: JSON.stringify({ inScope: ['a'], outOfScope: [], followUp: null, note: 'n' }),
      cost: 0.01,
    }))
    const redesigner = vi.fn(async () => ({ response: JSON.stringify(redesign), cost: 0.02 }))
    const deps = {
      db,
      github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
      readIssue: async () => ({ number: 5, title: 'T', body: 'Parse the verdict.' }),
      issues: { updateIssueBody: vi.fn() },
      inTransaction: (work: (tx: typeof db) => Promise<unknown>) => work(db),
      api: {
        changedFiles: async () => {
          if (!compare) throw new Error('GitHub answered 502')
          return [{ path: 'src/verdict.ts', status: 'modified' }]
        },
      },
      sameDefectJudge,
      drafter,
      redesigner,
      now: () => at,
    } as unknown as CoordinatorDeps
    return { deps, sameDefectJudge, drafter, redesigner }
  }

  it('records a redesign draft in trial once, judging the rounds once over three passes', async () => {
    const { deps, sameDefectJudge, redesigner, drafter } = depsWith(
      '{"same":true,"defect":"the parser misreads prose"}',
    )
    for (let pass = 0; pass < 3; pass++) await coordinate(deps, 'trial')
    expect(sameDefectJudge).toHaveBeenCalledTimes(1)
    expect(redesigner).toHaveBeenCalledTimes(1)
    expect(drafter).not.toHaveBeenCalled()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      exceptionKind: 'review_same_defect',
      action: 'redesign',
      outcome: 'trial',
      draft: { rule: 'a fenced verdict block parsed with JSON.parse' },
    })
  })

  it.each([{ title: 'Edited' }, { body: 'Edited' }])(
    'refuses a redesign when the issue changes between draft and apply (%o)',
    async (edit) => {
      const { deps, redesigner } = depsWith('{"same":true,"defect":"the parser misreads prose"}')
      const issue = { number: 5, title: 'T', body: 'Parse the verdict.', labels: [] }
      deps.readIssue = vi
        .fn<typeof deps.readIssue>()
        .mockResolvedValueOnce(issue)
        .mockResolvedValueOnce({ ...issue, ...edit })
      await coordinate(deps, 'auto')
      expect(redesigner).toHaveBeenCalledTimes(1)
      expect(deps.readIssue).toHaveBeenCalledTimes(2)
      expect(deps.issues.updateIssueBody).not.toHaveBeenCalled()
      expect(rows[0]).toMatchObject({
        action: 'redesign',
        outcome: 'refused',
        reason: expect.stringContaining('issue changed'),
      })
    },
  )

  it('records a failure and writes nothing when what the branch changes cannot be read', async () => {
    const { deps, redesigner } = depsWith(
      '{"same":true,"defect":"the parser misreads prose"}',
      false,
    )
    await coordinate(deps, 'auto')
    expect(redesigner).not.toHaveBeenCalled()
    expect(deps.issues.updateIssueBody).not.toHaveBeenCalled()
    expect(rows[0]).toMatchObject({
      exceptionKind: 'review_same_defect',
      action: 'redesign',
      outcome: 'failed',
    })
  })

  it.each(['auto', 'trial'] as const)(
    'records a draft declaring a protected file as a refused redesign in %s, and writes nothing',
    async (mode) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const gate = { ...draft, files: ['src/server/factory/test-weakening.ts'] }
      const { deps } = depsWith('{"same":true,"defect":"the parser misreads prose"}', true, gate)
      await coordinate(deps, mode)
      expect(deps.issues.updateIssueBody).not.toHaveBeenCalled()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        exceptionKind: 'review_same_defect',
        action: 'redesign',
        outcome: 'refused',
        draft: { files: ['src/server/factory/test-weakening.ts'] },
      })
      expect(String((rows[0] as { reason?: unknown }).reason)).toContain('quality gate')
    },
  )

  it('escalates a draft that declares no files', async () => {
    const noFiles: Record<string, unknown> = { ...draft }
    delete noFiles.files
    const { deps } = depsWith('{"same":true,"defect":"the parser misreads prose"}', true, noFiles)
    await coordinate(deps, 'auto')
    expect(deps.issues.updateIssueBody).not.toHaveBeenCalled()
    expect(rows[0]).toMatchObject({ exceptionKind: 'review_same_defect', action: 'escalate' })
  })

  it('scopes it as before when the judge finds different things', async () => {
    const { deps, redesigner, drafter } = depsWith('{"same":false,"defect":""}')
    await coordinate(deps, 'trial')
    expect(redesigner).not.toHaveBeenCalled()
    expect(drafter).toHaveBeenCalledTimes(1)
    expect(rows[0]).toMatchObject({
      exceptionKind: 'review_plateau',
      action: 'scope',
      outcome: 'trial',
    })
  })
})
