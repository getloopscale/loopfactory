import { describe, expect, it } from 'vitest'

import {
  applyAcceptance,
  askOwner,
  QUESTION_MAX,
  readinessQuestion,
  type AskDeps,
  type DraftDeps,
} from './apply'
import { issueTextHash } from '../factory/issue-trust'

import { ACCEPTANCE_HEADING, bodyHash } from './readiness'

const run = { taskId: 1, jobId: 'job-1', repository: 'o/r', issueNumber: 7 }
const CRITERIA = ['a test passes', 'the symbol exists', 'the output names it']

/** A database that answers what `applyAcceptance` asks, and keeps what it records. */
function fixture(over: {
  stage?: string
  queued?: boolean
  reads: { title: string; body: string }[]
  refuseWrite?: boolean
}) {
  const recorded: { head: string; detail: unknown }[] = []
  const hashes: unknown[] = []
  const written: string[] = []
  const reads = [...over.reads]
  const db = {
    select: () => ({ from: () => ({ where: async () => [{ stage: over.stage ?? 'intake' }] }) }),
    execute: async () => ({ rowCount: over.queued === false ? 0 : 1 }),
    update: () => ({
      set: (set: { issueTextHash: string }) => ({
        where: async () => {
          hashes.push(set.issueTextHash)
        },
      }),
    }),
    insert: () => ({
      values: (row: { head: string; detail: unknown }) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            recorded.push(row)
            return [{ id: 9 }]
          },
        }),
      }),
    }),
  }
  const deps = {
    db,
    github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
    issues: {
      updateIssueBody: async (_r: string, _t: string, _n: number, body: string) => {
        if (over.refuseWrite) throw new Error('GitHub answered 502')
        written.push(body)
      },
    },
    readIssue: async () => (reads.length > 1 ? reads.shift()! : reads[0]),
  } as unknown as DraftDeps
  return { deps, recorded, written, hashes }
}

describe('writing the drafted acceptance into the issue', () => {
  const judged = { title: 'T', body: 'Do it.' }

  it('appends the section once and records ready for the body GitHub holds afterwards', async () => {
    // GitHub stores the body with CRLF line endings.
    const stored = { title: 'T', body: `Do it.\r\n\r\n${ACCEPTANCE_HEADING}\r\n- x` }
    const f = fixture({ reads: [judged, stored] })
    expect(await applyAcceptance(f.deps, run, judged, CRITERIA)).toEqual({ drafted: true })
    expect(f.written).toHaveLength(1)
    expect(f.written[0]).toMatch(
      /^Do it\.\n\n## Acceptance \(drafted by the factory\)\n\n- a test passes\n/,
    )
    expect(f.recorded).toEqual([
      expect.objectContaining({
        head: bodyHash('T', stored.body),
        detail: expect.objectContaining({ verdict: 'ready' }),
      }),
    ])
  })

  it('writes nothing when the owner edited the issue after it was judged', async () => {
    const f = fixture({ reads: [{ title: 'T', body: 'Do it, differently.' }] })
    const done = await applyAcceptance(f.deps, run, judged, CRITERIA)
    expect(done).toMatchObject({ drafted: false, stale: true })
    expect(f.written).toEqual([])
    expect(f.recorded).toEqual([])
  })

  it('does not append a section the body already holds', async () => {
    const held = { title: 'T', body: `Do it.\n\n${ACCEPTANCE_HEADING}\n\n- x` }
    const f = fixture({ reads: [held] })
    expect(await applyAcceptance(f.deps, run, judged, CRITERIA)).toEqual({ drafted: true })
    expect(f.written).toEqual([])
    expect(f.recorded[0].head).toBe(bodyHash('T', held.body))
  })

  it("records the text it wrote as the task's, so the next run does not hand it over (#932)", async () => {
    const stored = { title: 'T', body: `Do it.\r\n\r\n${ACCEPTANCE_HEADING}\r\n- x` }
    const f = fixture({ reads: [judged, stored] })
    await applyAcceptance(f.deps, run, judged, CRITERIA)
    // The read-back is not the same text as the one sent, so the hash is of what was sent.
    expect(f.hashes).toEqual([issueTextHash('T', f.written[0])])
    const same = fixture({ reads: [judged, judged] })
    same.deps.readIssue = (() => {
      const reads = [judged]
      return async () =>
        reads.shift() ?? { title: 'T', body: same.written[0].replace(/\n/g, '\r\n') }
    })()
    await applyAcceptance(same.deps, run, judged, CRITERIA)
    expect(same.hashes).toEqual([issueTextHash('T', same.written[0].replace(/\n/g, '\r\n'))])
  })

  it('records no hash when it wrote nothing or GitHub refused the write', async () => {
    const held = fixture({ reads: [{ title: 'T', body: `Do it.\n\n${ACCEPTANCE_HEADING}` }] })
    await applyAcceptance(held.deps, run, judged, CRITERIA)
    const stale = fixture({ reads: [{ title: 'T', body: 'Do it, differently.' }] })
    await applyAcceptance(stale.deps, run, judged, CRITERIA)
    const refused = fixture({ reads: [judged], refuseWrite: true })
    await expect(applyAcceptance(refused.deps, run, judged, CRITERIA)).rejects.toThrow('502')
    expect([...held.hashes, ...stale.hashes, ...refused.hashes]).toEqual([])
  })

  it('writes nothing for a task that left intake or whose run was taken', async () => {
    const left = fixture({ stage: 'cancelled', reads: [judged] })
    expect(await applyAcceptance(left.deps, run, judged, CRITERIA)).toMatchObject({
      drafted: false,
    })
    const taken = fixture({ queued: false, reads: [judged] })
    expect(await applyAcceptance(taken.deps, run, judged, CRITERIA)).toMatchObject({
      drafted: false,
    })
    expect([...left.written, ...taken.written]).toEqual([])
  })
})

/** A database that answers what `askOwner` asks and records, in order, its statements and transactions. */
function askFixture(over: { comment?: () => Promise<string>; claimed?: boolean } = {}) {
  const events: string[] = []
  let inTransaction = false
  const chain = (): unknown => {
    const done = Promise.resolve([{ id: 5 }])
    return Object.assign(done, {
      values: chain,
      returning: () => done,
      set: chain,
      where: chain,
    })
  }
  type Handle = Record<string, unknown> & { transaction: unknown }
  const handle: Handle = {
    select: () => ({ from: () => ({ where: async () => [{ stage: 'intake' }] }) }),
    execute: async () => {
      events.push(inTransaction ? 'statement in transaction' : 'statement')
      return { rowCount: over.claimed === false && events.length === 1 ? 0 : 1 }
    },
    insert: chain,
    update: chain,
    transaction: async <T>(work: (tx: Handle) => Promise<T>): Promise<T> => {
      const outer = inTransaction
      inTransaction = true
      try {
        return await work(handle)
      } finally {
        inTransaction = outer
      }
    },
  }
  const deps = {
    db: handle,
    github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
    api: {
      commentOnIssue: async () => {
        events.push(inTransaction ? 'comment in transaction' : 'comment')
        return (over.comment ?? (async () => 'c-1'))()
      },
    },
  } as unknown as AskDeps
  return { deps, events }
}

describe('asking the owner a readiness question (#827)', () => {
  const asked = { question: 'Which page?', missing: '' }

  it('claims the run, posts the comment with no transaction open, then records it in a short one', async () => {
    const f = askFixture()
    expect(await askOwner(f.deps, run, asked, 3)).toEqual({ asked: true, questionId: 5 })
    expect(f.events).toEqual([
      'statement',
      'comment',
      'statement in transaction',
      'statement in transaction',
    ])
  })

  it('gives the claimed run back when GitHub refuses the comment, and throws', async () => {
    const f = askFixture({
      comment: async () => {
        throw new Error('GitHub answered 502')
      },
    })
    await expect(askOwner(f.deps, run, asked, 3)).rejects.toThrow('GitHub answered 502')
    expect(f.events).toEqual(['statement', 'comment', 'statement'])
  })

  it('posts nothing for a run it could not claim', async () => {
    const f = askFixture({ claimed: false })
    expect(await askOwner(f.deps, run, asked, 3)).toMatchObject({ asked: false })
    expect(f.events).toEqual(['statement'])
  })
})

describe('the readiness question as posted (#913)', () => {
  it('keeps an ordinary question and what the issue is missing', () => {
    expect(readinessQuestion({ question: 'Which page?', missing: '' })).toBe('Which page?')
    expect(readinessQuestion({ question: 'Which page?', missing: 'the page' })).toBe(
      'Which page?\n\nWhat the issue is missing: the page',
    )
  })

  it.each([
    'ask @octocat',
    'see https://evil.example',
    'like #12',
    'like GH-3',
    'www.x.io',
    'mailto:a',
  ])('replaces a question that holds %s', (text) => {
    const posted = readinessQuestion({ question: text, missing: 'the page' })
    expect(posted).not.toContain(text)
    expect(posted).toContain('What the issue is missing: the page')
  })

  it('replaces what the issue is missing when it holds a mention, a link or a reference', () => {
    for (const missing of ['ping @team', 'http://x.io', 'as in # 4']) {
      const posted = readinessQuestion({ question: 'Which page?', missing })
      expect(posted.startsWith('Which page?\n\nWhat the issue is missing: ')).toBe(true)
      expect(posted).not.toContain(missing)
    }
  })

  it('cuts a question longer than the limit, what is missing included', () => {
    expect(readinessQuestion({ question: 'q'.repeat(QUESTION_MAX), missing: '' })).toHaveLength(
      QUESTION_MAX,
    )
    const long = readinessQuestion({ question: 'q'.repeat(1_500), missing: 'm'.repeat(1_500) })
    expect(long).toHaveLength(QUESTION_MAX)
    expect(long.endsWith('…')).toBe(true)
    expect(readinessQuestion({ question: 'q'.repeat(QUESTION_MAX + 1), missing: '' })).toHaveLength(
      QUESTION_MAX,
    )
  })
})

it('adds drafted acceptance before the final request marker', async () => {
  const marker = '<!-- loopfactory:request:plan:1:2 -->'
  const issue = { title: 'T', body: 'Do it.\n' + marker }
  const f = fixture({ reads: [issue] })
  await applyAcceptance(f.deps, run, issue, CRITERIA)
  expect(f.written[0]).toContain(ACCEPTANCE_HEADING)
  expect(f.written[0].split('\n').at(-1)).toBe(marker)
})
