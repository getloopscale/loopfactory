import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ActionDeps } from './actions'
import { runDueRetries, runRetryPass } from './retry-waiting'

const cards: {
  id: number
  repository: string
  stage: string
  retryAt: string
  retryable: string
}[] = []

vi.mock('./queries', () => ({
  listFailedTasks: async () => cards,
  automaticRunsSincePerson: () => undefined,
}))

// The real retry asks for the repository's token first; the mock does the same and nothing else.
vi.mock('./actions', async (actual) => {
  const real = await actual<typeof import('./actions')>()
  return {
    ...real,
    retryAutomatically: vi.fn(async (deps: ActionDeps, taskId: number) => {
      const card = cards.find((c) => c.id === taskId)!
      await deps.github.installationToken(card.repository)
      if (card.repository === 'paulo/moved') throw new real.ActionRefused('it moved on')
    }),
  }
})

const { retryAutomatically } = await import('./actions')

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
const card = (id: number, repository: string, minutesAgo: number) => ({
  id,
  repository,
  stage: 'failed',
  retryAt: at(minutesAgo),
  retryable: 'quota',
})

const deps = {
  db: {},
  github: {
    installationToken: async (repository: string) => {
      if (repository === 'paulo/archived') throw new Error('the App is not installed on it')
      return { token: 't', expiresAt: new Date() }
    },
  },
} as unknown as ActionDeps

let logged: string[] = []

beforeEach(() => {
  cards.length = 0
  logged = []
  vi.mocked(retryAutomatically).mockClear()
  vi.spyOn(console, 'error').mockImplementation((line: string) => void logged.push(line))
})
afterEach(() => vi.restoreAllMocks())

describe('runDueRetries', () => {
  it('continues with the next due task when installationToken throws', async () => {
    cards.push(card(2, 'paulo/app', 5), card(1, 'paulo/archived', 50))

    expect(await runDueRetries(deps, { limit: 3 })).toEqual({ started: 1, skipped: 1, waiting: 0 })

    expect(vi.mocked(retryAutomatically).mock.calls.map(([, id]) => id)).toEqual([1, 2])
  })

  it('logs the failure with the task, its repository and the error', async () => {
    cards.push(card(1, 'paulo/archived', 50))

    await runDueRetries(deps, { limit: 3 })

    expect(logged.map((line) => JSON.parse(line))).toEqual([
      {
        event: 'retry_due_failed',
        taskId: 1,
        repository: 'paulo/archived',
        error: 'the App is not installed on it',
      },
    ])
  })

  it('counts a refused task as skipped and logs nothing for it', async () => {
    cards.push(card(1, 'paulo/moved', 50), card(2, 'paulo/app', 5))

    expect(await runDueRetries(deps, { limit: 3 })).toEqual({ started: 1, skipped: 1, waiting: 0 })
    expect(logged).toEqual([])
  })

  it('returns all deploy interruptions without spending the ordinary retry limit', async () => {
    cards.push(
      { ...card(1, 'paulo/app', 50), retryable: 'deploy' },
      card(2, 'paulo/app', 20),
      card(3, 'paulo/app', 10),
      { ...card(4, 'paulo/app', 1), retryable: 'deploy' },
    )

    expect(await runDueRetries(deps, { limit: 1 })).toEqual({ started: 3, skipped: 0, waiting: 0 })
    expect(vi.mocked(retryAutomatically).mock.calls.map(([, id]) => id)).toEqual([1, 2, 4])
  })

  it('takes the oldest first and counts a failed one against the limit', async () => {
    cards.push(card(3, 'paulo/app', 5), card(1, 'paulo/archived', 50), card(2, 'paulo/app', 20))

    expect(await runDueRetries(deps, { limit: 2 })).toEqual({ started: 1, skipped: 1, waiting: 0 })

    expect(vi.mocked(retryAutomatically).mock.calls.map(([, id]) => id)).toEqual([1, 2])
  })
})

describe('runRetryPass', () => {
  it('runs the conflict retries when the due-retry pass fails', async () => {
    const conflict = vi.fn(async () => ({ started: 1, skipped: 0 }))

    const result = await runRetryPass(
      deps,
      { limit: 3 },
      {
        runDueRetries: async () => {
          throw new Error('the database went away')
        },
        runConflictRetries: conflict,
      },
    )

    expect(result).toEqual({ due: undefined, conflict: { started: 1, skipped: 0 } })
    expect(conflict).toHaveBeenCalledWith(deps, { limit: 3 })
    expect(logged.map((line) => JSON.parse(line))).toEqual([
      { event: 'retry_due_pass_failed', error: 'the database went away' },
    ])
  })

  it('answers both halves when neither fails', async () => {
    const result = await runRetryPass(
      deps,
      { limit: 3 },
      {
        runDueRetries: async () => ({ started: 2, skipped: 0, waiting: 1 }),
        runConflictRetries: async () => ({ started: 0, skipped: 0 }),
      },
    )

    expect(result).toEqual({
      due: { started: 2, skipped: 0, waiting: 1 },
      conflict: { started: 0, skipped: 0 },
    })
  })
})
