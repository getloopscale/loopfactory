import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PgDialect } from 'drizzle-orm/pg-core'

import { changePlan, coordinatorAction, repository, task } from '../db/schema'
import { issueTextHash } from '../factory/issue-trust'

const sendBack = vi.hoisted(() => vi.fn())
vi.mock('../panel/actions', async (original) => ({
  ...(await original<typeof import('../panel/actions')>()),
  sendBackByCoordinator: sendBack,
}))

import { createIssuesApi } from '../github/issues-api'
import { GuardBlocked } from '../trust/guard'

import { applyDecision, type ApplyDeps } from './apply'
import type { Decision } from './decide'
import type { TaskException } from './exceptions'
import type { RedesignDraft } from './redesign'
import type { ScopeDraft } from './scope'

const gap = { repository: 'o/framework', title: 'The router lacks X', body: 'It cannot do X.' }
const draft = (over: Partial<ScopeDraft> = {}): ScopeDraft => ({
  inScope: ['link the gap'],
  outOfScope: [],
  followUp: null,
  note: 'Link the gap issue.',
  gap,
  ...over,
})
const decision = (d: ScopeDraft): Decision => ({ action: 'scope', reason: 'plateau', draft: d })
const exception = { taskId: 1, kind: 'review_plateau', head: 'abc' } as unknown as TaskException

function setup(
  opts: {
    enabled?: boolean
    open?: { number: number; title: string }[]
    source?: string
    stage?: string
    refuseWrite?: boolean
    body?: string
    recordedHash?: string
  } = {},
) {
  const inserted: Record<string, unknown>[] = []
  const plans: unknown[] = []
  const bodies: string[] = []
  const hashes: { set: unknown; where: unknown }[] = []
  const earlier: { reference: string }[] = []
  const rowsOf = (table: unknown) =>
    table === task
      ? [
          {
            id: 1,
            repository: 'o/r',
            issueNumber: 5,
            issueTextHash: opts.recordedHash ?? issueTextHash('t', 'Do it.'),
            stage: opts.stage ?? 'handoff',
            headSha: 'abc',
            source: opts.source ?? 'github',
            displayIdentifier: 'ENG-1',
          },
        ]
      : table === repository
        ? opts.enabled === undefined
          ? []
          : [{ enabled: opts.enabled }]
        : table === coordinatorAction
          ? earlier
          : []
  const chain = (rows: unknown[]): unknown =>
    new Proxy(
      {},
      {
        get: (_, key) =>
          key === 'then' ? (resolve: (v: unknown) => void) => resolve(rows) : () => chain(rows),
      },
    )
  const db = {
    select: () => ({ from: (table: unknown) => chain(rowsOf(table)) }),
    update: () => ({
      set: (set: unknown) => ({
        where: async (where: unknown) => {
          hashes.push({ set, where })
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        if (table === changePlan) plans.push(v)
        else inserted.push(v)
        return { onConflictDoNothing: async () => {} }
      },
    }),
  }
  const tokens: string[] = []
  const created: unknown[] = []
  const deps = {
    db,
    inTransaction: (work: (tx: typeof db) => Promise<unknown>) => work(db),
    github: {
      installationToken: async (repo: string) => {
        tokens.push(repo)
        return { token: `tok-${repo}`, expiresAt: new Date() }
      },
    },
    issues: {
      createIssue: async (repo: string, _t: string, issue: unknown) => {
        created.push([repo, issue])
        return { number: 77, url: 'u' }
      },
      updateIssueBody: async (_r: string, _t: string, _n: number, body: string) => {
        if (opts.refuseWrite) throw new Error('GitHub answered 502')
        bodies.push(body)
      },
    },
    listOpenIssues: async () =>
      (opts.open ?? []).map((i) => ({ ...i, body: '', labels: [], state: 'open' as const })),
    readIssue: async (_r: string, number: number) => ({
      number,
      title: 't',
      body: opts.body ?? 'Do it.',
      labels: [],
      state: 'open' as const,
    }),
  } as unknown as ApplyDeps
  return { deps, plans, inserted, tokens, created, earlier, bodies, hashes }
}

beforeEach(() => {
  sendBack.mockReset()
})

describe('a rerun of the checks in a repository that keeps its own merge (#1573)', () => {
  it('is refused, and no rerun call reaches GitHub', async () => {
    const { deps, inserted } = setup()
    const reruns: number[] = []
    const ciChecks = {
      failedChecks: async () => [{ id: 5, name: 'ci', actions: true, url: '', summary: '' }],
      rerunFailedJobs: async (_r: string, _t: string, id: number) => {
        reruns.push(id)
        return { started: true as const }
      },
    }
    const kept = {
      taskId: 1,
      kind: 'checks_unchanged',
      head: 'abcdef1234abcdef1234abcdef1234abcdef1234@1',
      evidence: 'boom',
      pullRequestDelivery: true,
    } as TaskException
    const outcome = await applyDecision(
      { ...deps, ciChecks } as ApplyDeps,
      kept,
      { action: 'rerun_checks', reason: 'flaky' },
      'auto',
    )
    expect(outcome).toBe('refused')
    expect(reruns).toEqual([])
    expect(inserted[0]).toMatchObject({ action: 'rerun_checks', outcome: 'refused' })
    expect(String(inserted[0].reason)).toContain('keeps its own merge')
  })
})

describe('a Linear task', () => {
  it('is not scoped: nothing is filed and nothing reaches GitHub with a negative number', async () => {
    const { deps, created } = setup({ enabled: true, source: 'linear' })
    const outcome = await applyDecision(
      deps,
      exception,
      decision(draft({ gap: null, followUp: null })),
      'auto',
    ).catch((error: Error) => error.message)
    expect(String(outcome)).not.toBe('applied')
    expect(created).toHaveLength(0)
    expect(sendBack).not.toHaveBeenCalled()
  })
})

describe('applying a gap draft', () => {
  it('files the issue with the target repository token and sends the task back naming it', async () => {
    const { deps, inserted, tokens, created } = setup({ enabled: true })
    expect(await applyDecision(deps, exception, decision(draft()), 'auto')).toBe('applied')
    expect(tokens).toContain('o/framework')
    expect(created).toHaveLength(1)
    expect(sendBack.mock.calls[0][2]).toContain('o/framework#77')
    expect(inserted[0]).toMatchObject({
      outcome: 'applied',
      draft: { gapIssue: 'o/framework#77' },
    })
  })

  it('names an open issue with the same title instead of filing another', async () => {
    const { deps, created } = setup({
      enabled: true,
      open: [{ number: 12, title: 'the router lacks x' }],
    })
    await applyDecision(deps, exception, decision(draft()), 'auto')
    expect(created).toHaveLength(0)
    expect(sendBack.mock.calls[0][2]).toContain('o/framework#12')
  })

  it('files in the task repository without it being enabled', async () => {
    const { deps, created } = setup()
    await applyDecision(
      deps,
      exception,
      decision(draft({ gap: { ...gap, repository: 'o/r' } })),
      'auto',
    )
    expect(created).toHaveLength(1)
  })

  it('refuses a repository that is neither the task’s nor enabled, and files nothing', async () => {
    for (const enabled of [undefined, false]) {
      const { deps, created, tokens, inserted } = setup({ enabled })
      expect(await applyDecision(deps, exception, decision(draft()), 'auto')).toBe('refused')
      expect(created).toHaveLength(0)
      expect(tokens).not.toContain('o/framework')
      expect(sendBack).not.toHaveBeenCalled()
      expect(inserted[0]).toMatchObject({ outcome: 'refused' })
    }
  })

  it('reuses the issue an earlier decision recorded when the send-back failed before', async () => {
    const { deps, created, earlier } = setup({ enabled: true })
    earlier.push({ reference: 'o/framework#40' })
    await applyDecision(deps, exception, decision(draft()), 'auto')
    expect(created).toHaveLength(0)
    expect(sendBack.mock.calls[0][2]).toContain('o/framework#40')
  })

  it('records the reference when the send-back fails after the issue was filed', async () => {
    const { deps, inserted } = setup({ enabled: true })
    sendBack.mockImplementation(() => {
      throw new Error('boom')
    })
    expect(await applyDecision(deps, exception, decision(draft()), 'auto')).toBe('failed')
    expect(inserted[0]).toMatchObject({ outcome: 'failed', draft: { gapIssue: 'o/framework#77' } })
  })

  it('records a failure when the target repository is inaccessible', async () => {
    const { deps, created, inserted } = setup({ enabled: true })
    deps.github.installationToken = async (repo: string) => {
      if (repo === 'o/framework') throw new Error('not installed')
      return { token: 't', expiresAt: new Date() }
    }
    expect(await applyDecision(deps, exception, decision(draft()), 'auto')).toBe('failed')
    expect(created).toHaveLength(0)
    expect(inserted[0]).toMatchObject({ outcome: 'failed' })
  })

  it('files the gap issue through the trust guard, and files nothing when it blocks (#1956)', async () => {
    const guarded: string[] = []
    const posted: { url: string; body: unknown }[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      posted.push({ url, body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({ number: 78, html_url: 'u' }), { status: 201 })
    }
    const through = (block: boolean) =>
      createIssuesApi(fetch, async (text) => {
        guarded.push(text)
        if (block) throw new GuardBlocked('prohibited_content', 'a slur')
        return `guarded: ${text}`
      })

    const { deps } = setup({ enabled: true })
    const issues = through(false)
    expect(await applyDecision({ ...deps, issues }, exception, decision(draft()), 'auto')).toBe(
      'applied',
    )
    expect(guarded).toHaveLength(2)
    expect(guarded[0]).toBe(gap.title)
    expect(guarded[1]).toContain(gap.body)
    expect(posted).toEqual([
      {
        url: 'https://api.github.com/repos/o/framework/issues',
        body: { title: `guarded: ${gap.title}`, body: `guarded: ${guarded[1]}` },
      },
    ])

    posted.length = 0
    const blocked = setup({ enabled: true })
    expect(
      await applyDecision(
        { ...blocked.deps, issues: through(true) },
        exception,
        decision(draft()),
        'auto',
      ),
    ).toBe('failed')
    expect(posted).toEqual([])
    // The decision's row names the policy that blocked the issue.
    expect(blocked.inserted[0]).toMatchObject({ outcome: 'failed' })
    expect(String(blocked.inserted[0].reason)).toContain('policy prohibited_content')
  })

  it('only records the decision in trial', async () => {
    const { deps, created, inserted } = setup({ enabled: true })
    expect(await applyDecision(deps, exception, decision(draft()), 'trial')).toBe('trial')
    expect(created).toHaveLength(0)
    expect(sendBack).not.toHaveBeenCalled()
    expect(inserted[0]).toMatchObject({ outcome: 'trial' })
  })
})

describe("an edit of the task's issue body records the text it left (#932)", () => {
  const before = issueTextHash('t', 'Do it.')
  const guard = (where: unknown) => new PgDialect().sqlToQuery(where as never).params

  it('records the scoped body, over the hash of the body it read, before the task is sent back', async () => {
    const { deps, bodies, hashes } = setup({ enabled: true })
    sendBack.mockImplementation(async () => {
      expect(hashes).toHaveLength(1)
    })
    const scoped = decision(draft({ gap: null }))
    expect(await applyDecision(deps, exception, scoped, 'auto')).toBe('applied')
    expect(bodies).toHaveLength(1)
    expect(hashes[0].set).toEqual({ issueTextHash: issueTextHash('t', bodies[0]) })
    expect(guard(hashes[0].where)).toEqual([1, before])
    expect(sendBack).toHaveBeenCalledTimes(1)
  })

  it('keeps a request marker last after scope and blocker edits', async () => {
    const marker = '<!-- loopfactory:request:plan:3:4 -->'
    const body = 'Do it.\n' + marker
    const blocked: Decision = { action: 'blocked_by', reason: 'waits', blockedBy: 9 }
    for (const action of [decision(draft({ gap: null })), blocked]) {
      const { deps, bodies } = setup({
        body,
        recordedHash: issueTextHash('t', body),
        enabled: true,
      })
      expect(await applyDecision(deps, exception, action, 'auto')).toBe('applied')
      expect(bodies[0].split('\n').at(-1)).toBe(marker)
    }
  })

  it('records the body with its `Blocked by` line', async () => {
    const { deps, bodies, hashes } = setup({ stage: 'handoff' })
    const blocked: Decision = { action: 'blocked_by', reason: 'waits', blockedBy: 9 }
    expect(await applyDecision(deps, exception, blocked, 'auto')).toBe('applied')
    expect(bodies).toEqual(['Do it.\n\nBlocked by #9'])
    expect(hashes[0].set).toEqual({ issueTextHash: issueTextHash('t', bodies[0]) })
    expect(guard(hashes[0].where)).toEqual([1, before])
  })

  it('records nothing when GitHub refuses the write, or in trial', async () => {
    const refused = setup({ enabled: true, refuseWrite: true })
    const scoped = decision(draft({ gap: null }))
    expect(await applyDecision(refused.deps, exception, scoped, 'auto')).toBe('failed')
    const blocked: Decision = { action: 'blocked_by', reason: 'waits', blockedBy: 9 }
    expect(await applyDecision(refused.deps, exception, blocked, 'auto')).toBe('failed')
    const trial = setup({ enabled: true })
    await applyDecision(trial.deps, exception, scoped, 'trial')
    expect([...refused.hashes, ...trial.hashes]).toEqual([])
    expect(sendBack).not.toHaveBeenCalled()
  })
})

describe('applying a redesign (#1354)', () => {
  const before = issueTextHash('t', 'Do it.')
  const guard = (where: unknown) => new PgDialect().sqlToQuery(where as never).params
  const redesigned = (over: Partial<RedesignDraft> = {}): Decision => ({
    action: 'redesign',
    reason: 'one defect class',
    redesignIssue: { title: 't', body: 'Do it.', hash: before, headSha: 'abc' },
    redesign: {
      defect: 'the parser misreads prose',
      input: 'unstructured',
      signal: 'declared_field',
      remove: ['the heuristic parser'],
      rule: 'a fenced verdict block parsed with JSON.parse',
      acceptance: ['The verdict is a fenced `verdict` block.'],
      tests: ['a verdict block with prose around it is read whole'],
      note: 'Remove the heuristic and parse the block.',
      files: ['src/server/factory/verdict.ts'],
      ...over,
    },
  })
  const sameDefect = { ...exception, kind: 'review_same_defect' } as TaskException

  it('keeps a request marker last after a redesign', async () => {
    const marker = '<!-- loopfactory:request:plan:3:4 -->'
    const body = 'Do it.\n' + marker
    const hash = issueTextHash('t', body)
    const { deps, bodies } = setup({ body, recordedHash: hash })
    const action = redesigned()
    if (action.action !== 'redesign') throw new Error('Missing redesign')
    expect(
      await applyDecision(
        deps,
        sameDefect,
        { ...action, redesignIssue: { title: 't', body, hash, headSha: 'abc' } },
        'auto',
      ),
    ).toBe('applied')
    expect(bodies[0].split('\n').at(-1)).toBe(marker)
  })

  it('appends the section, records the edit over the hash it started from, then sends the task back with the note', async () => {
    const { deps, bodies, hashes, inserted, plans } = setup()
    sendBack.mockImplementation(async () => {
      expect(hashes).toHaveLength(1)
    })
    expect(await applyDecision(deps, sameDefect, redesigned(), 'auto')).toBe('applied')
    expect(bodies).toHaveLength(1)
    expect(bodies[0].startsWith('Do it.\n\n## Factory')).toBe(true)
    expect(bodies[0]).toContain("This is the factory's design decision")
    expect(bodies[0]).toContain('a fenced verdict block parsed with JSON.parse')
    expect(hashes[0].set).toEqual({ issueTextHash: issueTextHash('t', bodies[0]) })
    expect(guard(hashes[0].where)).toEqual([1, before])
    expect(sendBack).toHaveBeenCalledTimes(1)
    const [, taskId, note, opts] = sendBack.mock.calls[0]
    expect(taskId).toBe(1)
    expect(note).toContain("Factory's design decision")
    expect(note).toContain('Remove the heuristic and parse the block.')
    expect(opts).toEqual({ fromReview: true })
    expect(plans).toMatchObject([
      {
        taskId: 1,
        plan: { acceptance: [{ statement: 'The verdict is a fenced `verdict` block.' }] },
      },
    ])
    expect(inserted[0]).toMatchObject({
      exceptionKind: 'review_same_defect',
      action: 'redesign',
      outcome: 'applied',
      draft: { defect: 'the parser misreads prose', rule: expect.any(String) },
    })
  })

  it('refuses a redesign when the task hash changed even if the issue was restored', async () => {
    const { deps, bodies, hashes } = setup({ recordedHash: issueTextHash('t', 'New text') })
    expect(await applyDecision(deps, sameDefect, redesigned(), 'auto')).toBe('refused')
    expect(bodies).toEqual([])
    expect(hashes).toEqual([])
    expect(sendBack).not.toHaveBeenCalled()
  })

  it('applies a redesign when only its prose mentions protected files', async () => {
    const { deps, bodies, inserted } = setup()
    const files = ['src/server/self-deploy/source.ts']
    const rule = 'Read the source without changing src/server/factory/security-review.ts.'
    const decision = redesigned({ files, rule })
    expect(await applyDecision(deps, sameDefect, decision, 'auto')).toBe('applied')
    expect(bodies[0]).toContain(rule)
    expect(inserted[0]).toMatchObject({ draft: { files, rule } })
    expect(sendBack).toHaveBeenCalledTimes(1)
  })

  it.each(['auto', 'trial'] as const)(
    'refuses a repeated recogniser before applying the redesign in %s',
    async (mode) => {
      const { deps, bodies, hashes, plans, inserted } = setup()
      const decision = redesigned({ signal: 'parser' })
      expect(await applyDecision(deps, sameDefect, decision, mode)).toBe('refused')
      expect(inserted).toMatchObject([
        {
          outcome: 'refused',
          draft: decision.redesign,
          reason: expect.stringContaining('explicit signal'),
        },
      ])
      expect(bodies).toEqual([])
      expect(hashes).toEqual([])
      expect(plans).toEqual([])
      expect(sendBack).not.toHaveBeenCalled()
    },
  )

  it('refuses a draft declaring a file in QUALITY_GATES, and changes nothing', async () => {
    const { deps, bodies, hashes, inserted } = setup()
    const gate = redesigned({ files: ['src/server/factory/test-weakening.ts'] })
    for (const mode of ['auto', 'trial'] as const) {
      expect(await applyDecision(deps, sameDefect, gate, mode)).toBe('refused')
    }
    expect(bodies).toEqual([])
    expect(hashes).toEqual([])
    expect(sendBack).not.toHaveBeenCalled()
    expect(inserted[0]).toMatchObject({ outcome: 'refused' })
    expect(String(inserted[0].reason)).toContain('quality gate')
  })

  it('only records the draft in trial', async () => {
    const { deps, bodies, inserted } = setup()
    expect(await applyDecision(deps, sameDefect, redesigned(), 'trial')).toBe('trial')
    expect(bodies).toEqual([])
    expect(sendBack).not.toHaveBeenCalled()
    expect(inserted[0]).toMatchObject({
      outcome: 'trial',
      draft: { note: 'Remove the heuristic and parse the block.' },
    })
  })

  it('is refused for a task the transition table does not let the coordinator send back', async () => {
    const { deps, bodies } = setup({ stage: 'build' })
    expect(await applyDecision(deps, sameDefect, redesigned(), 'auto')).toBe('refused')
    expect(bodies).toEqual([])
  })
})
