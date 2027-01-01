import { describe, expect, it, vi } from 'vitest'

import type { TaskHistory } from './evidence'
import { passChangeOf, passCommitsOf } from './pass-change'

const start = new Date('2026-12-20T10:00:00Z').getTime()
const minute = (n: number) => new Date(start + n * 60_000)
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)
const D = 'd'.repeat(40)

const pass = (at: number, role = 'builder') => ({
  role,
  conversation: false,
  attempt: 1,
  ok: true,
  durationMs: 1000,
  costUsd: null,
  at: minute(at),
})
const push = (at: number, detail: Record<string, unknown>) => ({
  stage: 'push',
  detail: { branch: 'factory/1', ...detail },
  at: minute(at),
})

/** A first build, an approval that asked for changes, a rework, a fix by the factory and a release. */
const history: TaskHistory = {
  reviews: [
    {
      round: 1,
      sha: B,
      verdict: 'changes',
      summary: 'missing test',
      findings: [],
      at: minute(3),
    },
  ],
  stages: [
    { stage: 'build', detail: { attempt: 1 }, at: minute(0) },
    push(2, { builder: true, from: A, sha: B }),
    { stage: 'review', detail: { sha: B }, at: minute(3) },
    { stage: 'build', detail: { rework: true }, at: minute(4) },
    push(6, { builder: true, rework: true, from: B, sha: C }),
    push(7, { fixes: ['format'], from: C, sha: D }),
    { stage: 'done', detail: { sha: D }, at: minute(9) },
    { stage: 'released', detail: {}, at: minute(10) },
  ],
  passes: [pass(1), pass(5)],
}

describe('passCommitsOf (#2041)', () => {
  it('takes the push of a first build', () => {
    expect(passCommitsOf(history, { at: minute(1) })).toEqual({
      kind: 'pair',
      pair: { from: A, sha: B },
    })
  })

  it('takes the rework its own push, never the automatic fix or what came after', () => {
    expect(passCommitsOf(history, { at: minute(5) })).toEqual({
      kind: 'pair',
      pair: { from: B, sha: C },
    })
  })

  it('takes a resumed pass its push, not the push of the pass that follows', () => {
    const resumed: TaskHistory = {
      ...history,
      stages: [
        push(2, { builder: true, from: A, sha: B }),
        push(6, { builder: true, from: B, sha: C }),
      ],
      passes: [pass(1), pass(1.5, 'merger'), pass(5)],
    }
    // The merger pass ended before the push: the builder's push is after the next pass, so it is not guessed.
    expect(passCommitsOf(resumed, { at: minute(1) }).kind).toBe('none')
    expect(passCommitsOf(resumed, { at: minute(5) })).toEqual({
      kind: 'pair',
      pair: { from: B, sha: C },
    })
  })

  it('says a pass that pushed nothing pushed nothing', () => {
    const none = passCommitsOf({ ...history, stages: [] }, { at: minute(1) })
    expect(none).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/no push of this pass/),
    })
  })

  it('says a push from before commits were recorded is not recorded, never reading a later head', () => {
    const old: TaskHistory = {
      ...history,
      stages: [
        push(2, { agentSummary: 'done' }),
        { stage: 'done', detail: { sha: D }, at: minute(9) },
      ],
    }
    expect(passCommitsOf(old, { at: minute(1) })).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/before the factory recorded the commits/),
    })
  })

  it('never calls a failed push of a task that records commits a push from before they were recorded', () => {
    const failedFix: TaskHistory = {
      ...history,
      stages: [push(0, { builder: true, from: A, sha: B }), push(6, { fixes: ['format'] })],
      passes: [pass(-1), pass(5)],
    }
    expect(passCommitsOf(failedFix, { at: minute(5) })).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/no push of this pass is recorded/),
    })
  })

  it('says a builder push that never recorded its commit is unavailable', () => {
    const failed: TaskHistory = { ...history, stages: [push(2, { builder: true })] }
    expect(passCommitsOf(failed, { at: minute(1) })).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/did not record a pushed commit/),
    })
  })

  it('refuses to choose between two pushes of one pass', () => {
    const two: TaskHistory = {
      ...history,
      stages: [
        push(2, { builder: true, from: A, sha: B }),
        push(3, { builder: true, from: B, sha: C }),
      ],
      passes: [pass(1)],
    }
    expect(passCommitsOf(two, { at: minute(1) })).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/2 pushes follow this pass/),
    })
  })
})

describe('passChangeOf (#2041)', () => {
  it('reads the files of exactly the pass commits on its repository', async () => {
    const read = vi.fn(async () => ({
      files: [{ path: 'a.ts', status: 'modified', patch: '+x' }],
      truncated: false,
    }))
    const change = await passChangeOf(history, { at: minute(5) }, 'o/r', read)
    expect(read).toHaveBeenCalledExactlyOnceWith('o/r', B, C)
    expect(change).toEqual({
      kind: 'change',
      from: B,
      sha: C,
      files: [{ path: 'a.ts', status: 'modified', patch: '+x' }],
      truncated: false,
    })
  })

  it('says why when GitHub refuses, or there is no reader, and reads nothing for unknown commits', async () => {
    const refused = await passChangeOf(history, { at: minute(1) }, 'o/r', async () => {
      throw new Error('404 comparing')
    })
    expect(refused).toEqual({
      kind: 'unavailable',
      reason: 'the change could not be read: 404 comparing',
      pair: { from: A, sha: B },
    })
    expect(await passChangeOf(history, { at: minute(1) }, 'o/r', undefined)).toMatchObject({
      kind: 'unavailable',
      pair: { from: A, sha: B },
    })
    const read = vi.fn()
    expect(
      await passChangeOf({ ...history, stages: [] }, { at: minute(1) }, 'o/r', read),
    ).toMatchObject({ kind: 'unavailable' })
    expect(read).not.toHaveBeenCalled()
  })
})
