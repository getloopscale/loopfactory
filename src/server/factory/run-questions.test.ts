import { describe, expect, it, vi } from 'vitest'

import { createGithubApi } from '../github/pulls'
import { GuardBlocked } from '../trust/guard'

import { Run } from './run'
import { Asked } from './run-support'
import { questionComment } from './waiting'

vi.mock('./stages', async (original) => ({
  ...(await original<typeof import('./stages')>()),
  enterRunStage: async () => {},
}))

describe('a question at the end of a builder summary (#871)', () => {
  const SUMMARY = 'I did half.\nQUESTION: A or B?\nLEARNED: tests run with vitest'

  /** A Run with only what the builder's rework and its continuation after a refuted claim touch. */
  const builderRun = (askQuestions: boolean | undefined, summary = SUMMARY) => {
    const run = Object.create(Run.prototype) as Record<string, unknown>
    const asked: [string, number][] = []
    run.c = {
      deps: { db: {}, checks: [] },
      taskId: 1,
      state: { current: 'review' },
      repo: { egress: [], ...(askQuestions === undefined ? {} : { askQuestions }) },
    }
    run.builder = { name: 'claude', resume: async () => ({ ok: true, summary }) }
    run.sessionId = 'sess'
    run.sandbox = { backend: {} }
    run.usesChangesets = false
    run.agentTimeout = async () => 1_000
    run.settle = async (_h: unknown, _r: unknown, _a: unknown, go: () => unknown) =>
      Promise.resolve(go()).then(() => ({ ok: true, summary, sessionId: 'sess' }))
    run.keepLearned = async () => {}
    run.keepGaps = async () => {}
    run.hasNothingToCommit = async () => true
    run.ask = async (text: string, attempt: number) => {
      asked.push([text, attempt])
      throw new Error('parked')
    }
    const call = (name: string, ...args: unknown[]) =>
      (run as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args)
    return {
      asked,
      rework: () => call('rework', 3, [], []),
      refuted: () => call('buildAfterRefutedClaim', { summary: 'not resolved', findings: [] }),
    }
  }

  for (const path of ['rework', 'refuted'] as const) {
    it(`parks ${path} on the question, without the LEARNED: lines, when the agent may ask`, async () => {
      for (const setting of [true, undefined]) {
        const run = builderRun(setting)
        await expect(run[path]()).rejects.toThrow('parked')
        expect(run.asked).toEqual([['A or B?', path === 'rework' ? 3 : 1]])
      }
    })

    it(`goes on in ${path} with the question as a summary when questions are off`, async () => {
      const run = builderRun(false)
      const result = await run[path]()
      expect(run.asked).toEqual([])
      expect(result).toEqual(path === 'rework' ? undefined : { changed: false, summary: SUMMARY })
    })
  }

  it('asks a question about a forbidden path exactly as the builder wrote it (#1543)', async () => {
    const question =
      'May I add `.github/workflows/ci.yml` as the sole exception to that restriction?'
    const run = builderRun(true, `QUESTION: ${question}`)
    await expect(run.rework()).rejects.toThrow('parked')
    expect(run.asked).toEqual([[question, 3]])
  })

  it('asks a question with a blank line before its options, whole', async () => {
    const run = builderRun(
      true,
      'I did half.\n\nQUESTION: A or B?\n\nA) rename\nB) keep\nLEARNED: a fact',
    )
    await expect(run.rework()).rejects.toThrow('parked')
    expect(run.asked).toEqual([['A or B?\n\nA) rename\nB) keep', 3]])
  })
})

describe("the builder's question passes the trust guard (#1956)", () => {
  const parked = (guard: (text: string) => Promise<string>) => {
    const posted: { url: string; body: unknown }[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      posted.push({ url, body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({ id: 55 }), { status: 201 })
    }
    const deleted: string[] = []
    const tx = {
      insert: () => ({ values: () => ({ returning: async () => [{ id: 1 }] }) }),
      update: () => ({ set: () => ({ where: async () => {} }) }),
    }
    const run = Object.create(Run.prototype) as Record<string, unknown>
    run.c = {
      deps: {
        db: { transaction: (work: (t: typeof tx) => Promise<unknown>) => work(tx) },
        sandbox: {
          name: 'fake',
          restore: async () => {},
          deleteSnapshot: async (id: string) => {
            deleted.push(id)
          },
        },
      },
      taskId: 4,
      row: { repository: 'o/r', issueNumber: 7 },
      api: createGithubApi(fetch, async () => {}, guard),
      token: 'tok',
      state: { current: 'build' },
    }
    run.sandbox = { snapshot: async () => 'snap-1' }
    run.sessionId = 'sess'
    run.builder = { name: 'claude' }
    run.cost = 0
    run.securitySeen = new Set()
    const ask = () =>
      (run as unknown as { ask: (text: string, attempt: number) => Promise<never> }).ask(
        'A or B?',
        1,
      )
    return { ask, posted, deleted }
  }

  it('posts the question comment as the guard answered it', async () => {
    const guarded: string[] = []
    const run = parked(async (text) => {
      guarded.push(text)
      return `${text}\n(guarded)`
    })
    await expect(run.ask()).rejects.toBeInstanceOf(Asked)
    expect(guarded).toEqual([questionComment(4, 'A or B?')])
    expect(run.posted).toEqual([
      {
        url: 'https://api.github.com/repos/o/r/issues/7/comments',
        body: { body: `${questionComment(4, 'A or B?')}\n(guarded)` },
      },
    ])
  })

  it('posts nothing when the guard blocks it, and gives the snapshot back', async () => {
    const run = parked(async () => {
      throw new GuardBlocked('pii', 'an address')
    })
    await expect(run.ask()).rejects.toThrow(/policy pii/)
    expect(run.posted).toEqual([])
    expect(run.deleted).toEqual(['snap-1'])
  })
})
