import { describe, expect, it } from 'vitest'

import { evaluationViews, type EvaluationJob } from './evaluation-view'

const job = (over: Partial<EvaluationJob> & { id: string; taskId: number }): EvaluationJob => ({
  running: false,
  leasedAt: null,
  availableAt: '2026-12-31T13:00:00Z',
  createdAt: '2026-12-31T13:00:00Z',
  ...over,
})

describe('evaluationViews', () => {
  it('says a running evaluation started at its first lease', () => {
    const views = evaluationViews([
      job({ id: 'a', taskId: 3285, running: true, leasedAt: new Date('2026-12-31T13:48:12Z') }),
    ])

    expect(views.get(3285)).toEqual({ state: 'running', since: '2026-12-31T13:48:12.000Z' })
  })

  it('places the waiting evaluations from 1, in the order the worker leases them', () => {
    const views = evaluationViews([
      job({ id: 'run', taskId: 1, running: true, leasedAt: '2026-12-31T12:00:00Z' }),
      job({ id: 'late', taskId: 2, availableAt: '2026-12-31T14:00:00Z' }),
      job({ id: 'b', taskId: 3, createdAt: '2026-12-31T13:05:00Z' }),
      job({ id: 'a', taskId: 4, createdAt: '2026-12-31T13:05:00Z' }),
      job({ id: 'first', taskId: 5 }),
    ])

    expect(views.get(5)).toEqual({ state: 'waiting', position: 1 })
    expect(views.get(4)).toEqual({ state: 'waiting', position: 2 })
    expect(views.get(3)).toEqual({ state: 'waiting', position: 3 })
    expect(views.get(2)).toEqual({ state: 'waiting', position: 4 })
  })

  it('says a task with a running job is running, though another of its jobs waits', () => {
    const views = evaluationViews([
      job({ id: 'old', taskId: 7 }),
      job({ id: 'now', taskId: 7, running: true, leasedAt: '2026-12-31T13:48:12Z' }),
    ])

    expect(views.get(7)).toEqual({ state: 'running', since: '2026-12-31T13:48:12.000Z' })
  })

  it('gives a task with two waiting jobs the better place', () => {
    const views = evaluationViews([
      job({ id: 'x', taskId: 8, availableAt: '2026-12-31T13:10:00Z' }),
      job({ id: 'y', taskId: 9, availableAt: '2026-12-31T13:20:00Z' }),
      job({ id: 'z', taskId: 8, availableAt: '2026-12-31T13:30:00Z' }),
    ])

    expect(views.get(8)).toEqual({ state: 'waiting', position: 1 })
    expect(views.get(9)).toEqual({ state: 'waiting', position: 2 })
  })

  it('has nothing for a task with no live evaluation', () => {
    expect(evaluationViews([]).size).toBe(0)
  })
})
