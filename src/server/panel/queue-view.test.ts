import { describe, expect, it } from 'vitest'

import { stallOf } from './queue-view'

describe('why a queued task does not start (#2026)', () => {
  it('takes the finding of the queue of its repository', () => {
    const repository = [
      { taskId: 1, detail: '2 queued runs of acme/app, none started for 20 minutes' },
      { taskId: 2, detail: '2 queued runs of acme/app, none started for 20 minutes' },
    ]

    expect(stallOf([], repository)).toEqual(
      new Map([
        [1, '2 queued runs of acme/app, none started for 20 minutes'],
        [2, '2 queued runs of acme/app, none started for 20 minutes'],
      ]),
    )
  })

  it('prefers the finding of its own queued run, which names that run', () => {
    const own = [{ taskId: 1, detail: 'the job that should run it failed: boom' }]
    const repository = [{ taskId: 1, detail: '1 queued run of acme/app, none started' }]

    expect(stallOf(own, repository).get(1)).toBe('the job that should run it failed: boom')
  })

  it('has no entry for a task nothing was found for', () => {
    expect(stallOf([], []).has(3)).toBe(false)
  })
})
