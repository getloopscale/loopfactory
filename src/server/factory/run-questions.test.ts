import { describe, expect, it, vi } from 'vitest'

import { Run } from './run'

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

  it.each([
    'May I add `.github/workflows/ci.yml` as the sole exception to that restriction?',
    'May I add the file `.github/workflows/ci.yml` as the sole exception to that restriction?',
    'Can I edit README.md or can I edit .github/workflows/ci.yml?',
    'Can I edit .github/workflows/ci.yml to list the required checks?',
    'May I add `ci.yml` in `.github/workflows/`?',
  ])('parks on a scope decision for %s (#1543)', async (question) => {
    const run = builderRun(true, `QUESTION: ${question}`)
    await expect(run.rework()).rejects.toThrow('parked')
    expect(run.asked).toEqual([
      [
        'The factory cannot edit files under `.github/`, even with your permission. ' +
          'Should I continue without changing `.github/workflows/ci.yml`?\n\n' +
          'Yes: I’ll finish the permitted work and leave that change to a person.\n' +
          'No: Tell me what to do instead within that restriction.',
        3,
      ],
    ])
  })

  it('asks about proceeding without the requested workflow directory change', async () => {
    const run = builderRun(true, 'QUESTION: May I add a workflow in `.github/workflows/`?')
    await expect(run.rework()).rejects.toThrow('parked')
    expect(run.asked[0]?.[0]).toContain('without changing `.github/workflows/`')
  })

  it.each([
    'Should I remove .github/workflows/ci.yml from the acceptance criteria or leave it as a manual step?',
    'Should I add `.github/workflows/ci.yml` to `README.md` or keep the instructions generic?',
    'Should I add `.github/workflows/ci.yml` to `.gitignore` or keep it tracked?',
  ])('parks on the original scope options for %s', async (question) => {
    const run = builderRun(true, `QUESTION: ${question}`)
    await expect(run.rework()).rejects.toThrow('parked')
    expect(run.asked).toEqual([[question, 3]])
  })

  it('never parks on a forbidden edit request when questions are disabled', async () => {
    const run = builderRun(false, 'QUESTION: May I add the file `.github/workflows/ci.yml`?')
    await run.rework()
    expect(run.asked).toEqual([])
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
