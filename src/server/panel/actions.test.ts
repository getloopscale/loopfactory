import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

const accepted = vi.hoisted(() => ({
  calls: [] as number[],
  answer: { kind: 'integrated' } as { kind: string; reason?: string; error?: string },
}))
vi.mock('../factory/await-ci', async (original) => ({
  ...(await original<typeof import('../factory/await-ci')>()),
  acceptHandoffMerge: async (_deps: unknown, taskId: number) => {
    accepted.calls.push(taskId)
    return accepted.answer
  },
}))

import {
  ActionRefused,
  AutoMergeNotStopped,
  cancelTask,
  conflictNote,
  requestChanges,
  rerunChecksOf,
  resolveFinding,
  retry,
  withdrawSendBack,
  type ActionDeps,
  type RerunApi,
} from './actions'
import { bareSha } from '../coordinator/apply'
import { FakeGithub, githubAnswered } from '../../test/fake-github'
import { finding } from '../db/schema'
import { RateLimited } from '../github/rate-limit'

describe('conflictNote', () => {
  it('is the same note when no file is given', () => {
    expect(conflictNote('workspace')).not.toContain('Files in conflict')
    expect(conflictNote('workspace', [])).toBe(conflictNote('workspace'))
  })

  it('keeps the merge and regenerate instructions and fits the job input within 4,000 characters', () => {
    const files = Array.from({ length: 400 }, (_, i) => `${'deep/'.repeat(20)}file-${i}.ts`)
    const note = conflictNote('workspace', files)

    expect(note.length).toBeLessThanOrEqual(4_000)
    expect(note).toContain('git merge origin/workspace')
    expect(note).toContain('regenerated')
    expect(note).toContain('Files in conflict: ')
  })
})

describe('rerunChecksOf', () => {
  const row = (more = {}) => ({
    stage: 'handoff' as const,
    repository: 'o/r',
    headSha: 'abcdef1234',
    ...more,
  })
  const api = (failed: { id: number; name: string; actions: boolean }[]) => {
    const seen: string[] = []
    const ci = {
      failedChecks: async (_r: string, _t: string, sha: string) => {
        seen.push(sha)
        return failed.map((f) => ({ ...f, url: '', summary: '' }))
      },
      rerunFailedJobs: async (_r: string, _t: string, id: number) => {
        seen.push(`rerun ${id}`)
        return { started: true as const }
      },
    } satisfies RerunApi
    return { ci, seen }
  }

  it('reads and reruns the failed Actions jobs of the bare commit', async () => {
    const { ci, seen } = api([{ id: 5, name: 'ci', actions: true }])
    await expect(rerunChecksOf(row() as never, 't', ci, 'abcdef1234')).resolves.toContain('reran')
    expect(seen).toEqual(['abcdef1234', 'rerun 5'])
  })

  it('refuses when nothing failed on GitHub Actions', async () => {
    const { ci } = api([{ id: 5, name: 'ext', actions: false }])
    await expect(rerunChecksOf(row() as never, 't', ci, 'abcdef1234')).rejects.toThrow(
      ActionRefused,
    )
  })

  it('asks the transition table: a task still working has no checks to rerun', async () => {
    const { ci, seen } = api([{ id: 5, name: 'ci', actions: true }])
    await expect(
      rerunChecksOf(row({ stage: 'build' }) as never, 't', ci, 'abcdef1234'),
    ).rejects.toThrow(ActionRefused)
    expect(seen).toEqual([])
  })

  it('refuses a task that moved since the decision, so the guard and the rerun are of one commit', async () => {
    const { ci, seen } = api([{ id: 5, name: 'ci', actions: true }])
    await expect(
      rerunChecksOf(row({ headSha: 'newhead99' }) as never, 't', ci, 'abcdef1234'),
    ).rejects.toThrow('moved to newhead')
    expect(seen).toEqual([])
  })

  it('a refusal of GitHub to rerun is the action refusal', async () => {
    const { ci } = api([{ id: 5, name: 'ci', actions: true }])
    const refusing = {
      ...ci,
      rerunFailedJobs: async () => ({ started: false as const, refusal: 'no' }),
    }
    await expect(rerunChecksOf(row() as never, 't', refusing, 'abcdef1234')).rejects.toThrow('no')
  })
})

describe('bareSha', () => {
  it('takes the commit out of a handoff or failure identity', () => {
    expect(bareSha('abcdef1@42')).toBe('abcdef1')
    expect(bareSha('abcdef1')).toBe('abcdef1')
  })
})

describe('the follow-up of a pull request review', () => {
  it('names a Linear task by its identifier, never by its negative ordinal', async () => {
    const { followUpText } = await import('./actions')
    const base = { taskId: 1, repository: 'o/r', signature: 's', by: 'p', text: 'fix' }
    const linear = followUpText({ ...base, issueNumber: -3, item: 'ENG-12' })
    expect(linear.title + linear.body).toContain('ENG-12')
    expect(linear.title + linear.body).not.toContain('-3')
    expect(followUpText({ ...base, issueNumber: -3 }).body).not.toContain('-3')
    expect(followUpText({ ...base, issueNumber: 7 }).title).toContain('#7')
  })
})

describe('resolveFinding', () => {
  /**
   * One open snapshot finding. Each statement runs whole, as Postgres runs it, so two calls interleave only
   * between statements; an update applies only when its condition holds on the row as it is then.
   */
  function store(subject = 'snapshot', taskId: number | null = null) {
    const row = {
      id: 1,
      subject,
      ref: 'snap-1',
      taskId,
      resolvedAt: null as Date | null,
    }
    const conditions: string[] = []
    const sqlOf = (cond: SQL) => new PgDialect().sqlToQuery(cond)
    const db = {
      select: () => ({ from: () => ({ where: async () => [{ ...row }] }) }),
      update: () => ({
        set: (values: { resolvedAt: Date | null }) => {
          const apply = (cond: SQL) => {
            const { sql, params } = sqlOf(cond)
            conditions.push(sql)
            const open = sql.includes('"resolved_at" is null')
            const holds = open
              ? row.resolvedAt === null
              : sql.includes('"resolved_at" = ')
                ? row.resolvedAt?.getTime() === new Date(params[1] as string).getTime()
                : true
            if (holds) row.resolvedAt = values.resolvedAt
            return holds ? [{ id: row.id }] : []
          }
          return {
            where: (cond: SQL) => {
              const result = apply(cond)
              return Object.assign(Promise.resolve(result), {
                returning: async () => result,
              })
            },
          }
        },
      }),
    }
    return { row, db, conditions }
  }

  const depsWith = (db: unknown, deleteSnapshot: ActionDeps['deleteSnapshot']) =>
    ({ db, deleteSnapshot }) as unknown as ActionDeps

  it('acts once when two calls resolve the same finding at the same time', async () => {
    const { row, db } = store()
    const deleted: string[] = []
    const deps = depsWith(db, async (id) => {
      deleted.push(id)
    })

    const results = await Promise.allSettled([
      resolveFinding(deps, 1, 'delete_snapshot'),
      resolveFinding(deps, 1, 'delete_snapshot'),
    ])

    expect(deleted).toEqual(['snap-1'])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(refused.reason).toBeInstanceOf(ActionRefused)
    expect(row.resolvedAt).not.toBeNull()
  })

  it('claims the finding only while it is open, before its side effect', async () => {
    const { db, conditions } = store()
    let claimedFirst = false
    const deps = depsWith(db, async () => {
      claimedFirst = conditions.some((c) => c.includes('"resolved_at" is null'))
    })
    await resolveFinding(deps, 1, 'delete_snapshot')
    expect(claimedFirst).toBe(true)
  })

  it('leaves the finding open when its action fails, so it can be tried again', async () => {
    const { row, db } = store()
    let fail = true
    const deps = depsWith(db, async () => {
      if (fail) throw new Error('provider down')
    })

    await expect(resolveFinding(deps, 1, 'delete_snapshot')).rejects.toThrow('provider down')
    expect(row.resolvedAt).toBeNull()

    fail = false
    await expect(resolveFinding(deps, 1, 'delete_snapshot')).resolves.toEqual({ findingId: 1 })
    expect(row.resolvedAt).not.toBeNull()
  })

  it('refuses an action the finding does not allow without claiming it', async () => {
    const { row, db, conditions } = store()
    await expect(
      resolveFinding(
        depsWith(db, async () => undefined),
        1,
        'resume',
      ),
    ).rejects.toThrow(ActionRefused)
    expect(conditions).toEqual([])
    expect(row.resolvedAt).toBeNull()
  })

  describe('accept_merge, on a handoff_merge finding (#1081)', () => {
    const accept = (subject = 'handoff_merge', taskId: number | null = 5) => {
      const { row, db } = store(subject, taskId)
      accepted.calls = []
      return {
        row,
        run: () =>
          resolveFinding(
            depsWith(db, async () => undefined),
            1,
            'accept_merge',
          ),
      }
    }

    it('integrates the task from the merge and closes the finding', async () => {
      accepted.answer = { kind: 'integrated' }
      const { row, run } = accept()
      await expect(run()).resolves.toEqual({ findingId: 1 })
      expect(accepted.calls).toEqual([5])
      expect(row.resolvedAt).not.toBeNull()
    })

    it('closes the finding when the claim held and only the completion failed, which the next pass finishes', async () => {
      accepted.answer = { kind: 'pending', error: 'connection lost' }
      const { row, run } = accept()
      await expect(run()).resolves.toEqual({ findingId: 1 })
      expect(row.resolvedAt).not.toBeNull()
    })

    it('leaves the finding open when the merge cannot be accepted, so it can be tried again', async () => {
      accepted.answer = { kind: 'refused', reason: 'its pull request is not merged' }
      const { row, run } = accept()
      await expect(run()).rejects.toThrow(new ActionRefused('its pull request is not merged'))
      expect(row.resolvedAt).toBeNull()

      accepted.answer = { kind: 'already' }
      await expect(run()).resolves.toEqual({ findingId: 1 })
      expect(row.resolvedAt).not.toBeNull()
    })

    it('is not something to do about another finding, nor one with no task', async () => {
      const other = accept('snapshot')
      await expect(other.run()).rejects.toThrow(/accept_merge is not something to do/)
      const none = accept('handoff_merge', null)
      await expect(none.run()).rejects.toThrow(/has no task/)
      expect(none.row.resolvedAt).toBeNull()
      expect(accepted.calls).toEqual([])
    })
  })
})

describe('retry', () => {
  /** A query of any shape that ends in `rows`: every step returns the chain, and awaiting it gives the rows. */
  const chain = (rows: () => unknown[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) =>
        key === 'then'
          ? (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
              Promise.resolve().then(rows).then(resolve, reject)
          : () => chain(rows),
    })

  const setup = (opts: { claimed: boolean; deleteFails?: boolean }) => {
    const seen: string[] = []
    const row = { id: 7, stage: 'failed', repository: 'o/r', issueNumber: 42, headSha: 'abc' }
    const tx = {
      update: () => {
        seen.push('claim')
        return chain(() => (opts.claimed ? [{ id: 7 }] : []))
      },
      insert: () => chain(() => [{ id: 3 }]),
      select: () => chain(() => []),
    }
    const deps = {
      db: { select: () => chain(() => [row]) },
      github: { installationToken: async () => ({ token: 't' }) },
      api: {
        deleteBranch: async (_r: string, _t: string, branch: string) => {
          seen.push(`delete ${branch}`)
          if (opts.deleteFails) throw new Error('GitHub refused')
        },
      },
      inTransaction: async (work: (tx: never, enqueue: unknown) => Promise<unknown>) =>
        work(tx as never, async () => {
          seen.push('queue')
        }),
    } as unknown as ActionDeps
    return { deps, seen }
  }

  it('refuses a stale stage without deleting the branch', async () => {
    const { deps, seen } = setup({ claimed: false })
    await expect(retry(deps, 7)).rejects.toThrow(ActionRefused)
    expect(seen).toEqual(['claim'])
  })

  it('claims the stage before deleting the branch and queueing the run', async () => {
    const { deps, seen } = setup({ claimed: true })
    await expect(retry(deps, 7)).resolves.toEqual({ decisionId: 3 })
    expect(seen).toEqual(['claim', 'delete factory/42', 'queue'])
  })

  it('does not queue a run when the branch cannot be deleted', async () => {
    const { deps, seen } = setup({ claimed: true, deleteFails: true })
    await expect(retry(deps, 7)).rejects.toThrow('GitHub refused')
    expect(seen).toEqual(['claim', 'delete factory/42'])
  })
})

describe("the owner's cancel of a task that will not be done (#1732)", () => {
  const chain = (rows: () => unknown[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) =>
        key === 'then'
          ? (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
              Promise.resolve().then(rows).then(resolve, reject)
          : () => chain(rows),
    })

  const setup = (stage: string, opts: { claimed?: boolean } = {}) => {
    const seen: string[] = []
    const row = {
      id: 2813,
      stage,
      repository: 'getloopscale/factory-bench2-loop',
      issueNumber: 4,
      headSha: 'abc123',
      mergedSha: null,
      resolvedSha: null,
      pullRequestUrl: 'https://github.com/getloopscale/factory-bench2-loop/pull/9',
    }
    const api = new FakeGithub()
    const repo = api.repo('getloopscale/factory-bench2-loop').prepare()
    const pull = repo.pullRequest({
      number: 9,
      headRef: 'factory/4',
      baseRef: 'workspace',
      draft: true,
    })
    api.before('closePullRequest', () => void seen.push('close pull request'))
    const inserted: unknown[] = []
    const updated: unknown[] = []
    const tx = {
      update: () => ({
        set: (values: unknown) => {
          seen.push('claim')
          updated.push(values)
          return chain(() => (opts.claimed === false ? [] : [{ id: 2813 }]))
        },
      }),
      insert: () => ({
        values: (values: unknown) => {
          inserted.push(values)
          return chain(() => [])
        },
      }),
      execute: async () => {
        seen.push('delete queued jobs')
        return { rowCount: 0 }
      },
    }
    const deps = {
      db: { select: () => chain(() => [row]) },
      github: { installationToken: async () => ({ token: 't' }) },
      api,
      inTransaction: async (work: (tx: never) => Promise<unknown>) => work(tx as never),
    } as unknown as ActionDeps
    return { deps, seen, pull, api, inserted, updated }
  }

  it('ends a handed-over task cancelled, naming the owner and the reason, and closes its draft pull request', async () => {
    const { deps, seen, pull, inserted, updated } = setup('handoff')

    await expect(cancelTask(deps, 2813, '  Not worth doing.  ')).resolves.toEqual({
      taskId: 2813,
      closedPullRequest: 9,
    })

    expect(updated).toEqual([{ stage: 'cancelled' }])
    expect(inserted).toEqual([
      {
        taskId: 2813,
        stage: 'cancelled',
        detail: { reason: 'Not worth doing.', by: 'owner' },
      },
    ])
    expect(seen).toEqual(['claim', 'delete queued jobs', 'close pull request'])
    expect(pull.state).toBe('closed')
  })

  it('cancels a failed task too', async () => {
    const { deps, pull } = setup('failed')
    await cancelTask(deps, 2813, 'Done by hand elsewhere, not by the factory.')
    expect(pull.state).toBe('closed')
  })

  it.each(['merge', 'pr'])(
    'refuses a task in %s with the reason and changes nothing',
    async (stage) => {
      const { deps, seen, inserted } = setup(stage)
      await expect(cancelTask(deps, 2813, 'Not worth doing.')).rejects.toThrow(
        new ActionRefused(
          'the reviewer approved this work and the factory is merging it now: wait until it is delivered',
        ),
      )
      expect(seen).toEqual([])
      expect(inserted).toEqual([])
    },
  )

  it('asks for the reason', async () => {
    const { deps, seen } = setup('handoff')
    await expect(cancelTask(deps, 2813, '   ')).rejects.toThrow(
      new ActionRefused('say why this task will not be done'),
    )
    expect(seen).toEqual([])
  })

  it('closes no pull request when the task moved on before its stage was claimed', async () => {
    const { deps, seen, pull, inserted } = setup('handoff', { claimed: false })
    await expect(cancelTask(deps, 2813, 'Not worth doing.')).rejects.toThrow(
      new ActionRefused('this task moved on before it could be cancelled'),
    )
    expect(seen).toEqual(['claim'])
    expect(inserted).toEqual([])
    expect(pull.state).not.toBe('closed')
  })

  it('fails, so the transaction rolls back, when GitHub will not close the pull request', async () => {
    const { deps, api } = setup('handoff')
    api.fail('closePullRequest', githubAnswered(502, 'closing #9'))
    await expect(cancelTask(deps, 2813, 'Not worth doing.')).rejects.toThrow(/502/)
  })
})

describe('a send-back of a task that waits for its checks (#1073)', () => {
  const chain = (rows: () => unknown[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) =>
        key === 'then'
          ? (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
              Promise.resolve().then(rows).then(resolve, reject)
          : () => chain(rows),
    })

  const setup = () => {
    const seen: string[] = []
    const row = {
      id: 7,
      stage: 'done',
      repository: 'paulo/app',
      issueNumber: 42,
      headSha: 'abc123',
      awaitingCiSha: 'abc123',
      mergedSha: null,
      resolvedSha: null,
      pullRequestUrl: 'https://github.com/paulo/app/pull/12',
    }
    const api = new FakeGithub()
    const repo = api.repo('paulo/app').prepare()
    repo.heads.set('factory/42', 'abc123')
    const pull = repo.pullRequest({
      number: 12,
      headRef: 'factory/42',
      baseRef: 'workspace',
      autoMerge: true,
      autoMergeSha: 'abc123',
    })
    api.before('disableAutoMerge', () => void seen.push('auto-merge off'))
    const inserted: unknown[] = []
    const tx = {
      select: () => chain(() => [row]),
      update: (table: unknown) => {
        seen.push(table === finding ? 'clear finding' : 'claim')
        return chain(() => [{ id: 7 }])
      },
      insert: () => ({
        values: (values: unknown) => {
          inserted.push(values)
          return chain(() => [{ id: 3 }])
        },
      }),
    }
    const deps = {
      db: { select: () => chain(() => [row]) },
      github: { installationToken: async () => ({ token: 't' }) },
      api,
      inTransaction: async (work: (tx: never, enqueue: unknown) => Promise<unknown>) =>
        work(tx as never, async () => {
          seen.push('queue')
        }),
    } as unknown as ActionDeps
    return { deps, seen, pull, api, inserted }
  }

  it('turns auto-merge off on its pull request before the run is queued', async () => {
    const { deps, seen, pull, inserted } = setup()

    await requestChanges(deps, 7, 'Rename it.')

    // The finding of a review whose send-back GitHub stopped ends with the send-back a person made (#1083).
    expect(seen).toEqual(['claim', 'auto-merge off', 'queue', 'clear finding'])
    expect(pull).toMatchObject({ autoMerge: false, autoMergeSha: undefined })
    // The intake says so, for a withdrawal to turn it on again (#1082).
    expect(inserted).toContainEqual(
      expect.objectContaining({
        stage: 'intake',
        detail: expect.objectContaining({
          restore: { resolvedSha: null, awaitingCiSha: 'abc123', autoMerge: true },
        }),
      }),
    )
  })

  it('queues no run when GitHub will not turn auto-merge off', async () => {
    const { deps, seen, api, pull } = setup()
    api.fail('disableAutoMerge', githubAnswered(502, 'changing paulo/app#12'))

    await expect(requestChanges(deps, 7, 'Rename it.')).rejects.toThrow(/502/)

    expect(seen).not.toContain('queue')
    expect(pull.autoMerge).toBe(true)
  })

  it.each([
    ['answers 502', githubAnswered(502, 'changing paulo/app#12')],
    [
      'refuses for its rate limit',
      new RateLimited(403, 'graphql', new Date('2026-11-29T18:00:00Z'), ''),
    ],
  ])('says GitHub did not turn auto-merge off when it %s (#1083)', async (_, error) => {
    const { deps, seen, api } = setup()
    api.fail('disableAutoMerge', error)

    const refused = await requestChanges(deps, 7, 'Rename it.').catch((e: unknown) => e)

    expect(refused).toBeInstanceOf(AutoMergeNotStopped)
    expect(refused).toMatchObject({ pullRequestUrl: 'https://github.com/paulo/app/pull/12' })
    expect(seen).not.toContain('queue')
  })

  it('refuses, saying GitHub did not answer, when GitHub gives no token', async () => {
    const { deps, seen } = setup()
    const noToken = {
      ...deps,
      github: { installationToken: async () => Promise.reject(new Error('GitHub answered 503')) },
    } as unknown as ActionDeps

    // The merge queue is asked first (#1625): without a token nothing is pushed past a queue nobody saw.
    await expect(requestChanges(noToken, 7, 'Rename it.')).rejects.toThrow(
      new ActionRefused(
        'GitHub did not say whether https://github.com/paulo/app/pull/12 is in the merge queue, so nothing is pushed to it: GitHub answered 503. Try again in a moment.',
      ),
    )
    expect(seen).toEqual([])
  })

  it('refuses a send-back while its pull request is in the merge queue, with the reason (#1625)', async () => {
    const { deps, seen, api, pull } = setup()
    api.repo('paulo/app').mergeQueued.add(12)

    const refused = await requestChanges(deps, 7, 'Rename it.').catch((e: unknown) => e)

    expect(refused).toBeInstanceOf(ActionRefused)
    expect((refused as Error).message).toBe(
      "https://github.com/paulo/app/pull/12 is in the merge queue: a push to its branch would take it out of the queue and throw away its place and the merge group's checks, so the factory pushes nothing to it until GitHub merges it or the queue drops it. Try again once it leaves the queue.",
    )
    // Nothing claimed, queued or turned off.
    expect(seen).toEqual([])
    expect(pull.autoMerge).toBe(true)
  })

  it('sends back as before once the pull request is out of the merge queue (#1625)', async () => {
    const { deps, seen, api } = setup()

    await requestChanges(deps, 7, 'Rename it.')

    expect(api.callsTo('pullRequestInMergeQueue')).toEqual([[12]])
    expect(seen).toContain('queue')
  })

  it('refuses when GitHub merged the pull request meanwhile', async () => {
    const { deps, seen, pull } = setup()
    Object.assign(pull, { state: 'closed', merged: true, mergeCommitSha: 'm1', autoMerge: false })

    await expect(requestChanges(deps, 7, 'Rename it.')).rejects.toThrow(
      /already integrated: GitHub merged https:\/\/github.com\/paulo\/app\/pull\/12/,
    )
    expect(seen).toEqual(['claim'])
  })

  it('goes on when the pull request is gone: nothing is left to merge it', async () => {
    const { deps, seen, api } = setup()
    api.repo('paulo/app').pulls.length = 0

    await requestChanges(deps, 7, 'Rename it.')

    expect(seen).toEqual(['claim', 'queue', 'clear finding'])
  })

  it('refuses rather than queue a run with auto-merge unchecked when it has no GitHub', async () => {
    const { deps, seen } = setup()
    const withoutGithub = { ...deps, github: undefined, api: undefined }

    await expect(requestChanges(withoutGithub, 7, 'Rename it.')).rejects.toThrow(
      /only with GitHub to turn auto-merge off/,
    )
    expect(seen).toEqual(['claim'])
  })
})

describe('withdrawing a send-back of a task that waited for its checks (#1082)', () => {
  const chain = (rows: () => unknown[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, key) =>
        key === 'then'
          ? (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
              Promise.resolve().then(rows).then(resolve, reject)
          : () => chain(rows),
    })

  const setup = ({
    taken = false,
    autoMerge,
  }: { taken?: boolean; autoMerge?: boolean | undefined } = {}) => {
    const seen: string[] = []
    const row = {
      id: 7,
      stage: 'intake',
      repository: 'paulo/app',
      issueNumber: 42,
      headSha: 'abc123',
      awaitingCiSha: null,
      mergedSha: null,
      resolvedSha: null,
      pullRequestUrl: 'https://github.com/paulo/app/pull/12',
    }
    const intake = {
      stage: 'intake',
      at: new Date(),
      detail: {
        decision: 'request_changes',
        note: 'Rename it.',
        decisionId: 5,
        restore: {
          resolvedSha: null,
          awaitingCiSha: 'abc123',
          ...(autoMerge === undefined ? {} : { autoMerge }),
        },
      },
    }
    const waited = { stage: 'done', at: new Date(), detail: { awaitingChecks: ['ci'] } }
    const reads = [[row], [intake, waited]]
    const api = new FakeGithub()
    const repo = api.repo('paulo/app').prepare()
    repo.heads.set('factory/42', 'abc123')
    const pull = repo.pullRequest({
      number: 12,
      headRef: 'factory/42',
      baseRef: 'workspace',
      mergeableState: 'blocked',
    })
    api.before('enableAutoMerge', () => void seen.push('auto-merge on'))
    const restored: unknown[] = []
    const tx = {
      update: () => ({
        set: (values: unknown) => {
          restored.push(values)
          return chain(() => [{ id: 7 }])
        },
      }),
      insert: () => chain(() => [{ id: 9 }]),
    }
    const deps = {
      db: { select: () => chain(() => reads.shift() ?? []) },
      github: { installationToken: async () => ({ token: 't' }) },
      api,
      inTransaction: async (
        work: (tx: never, enqueue: unknown, dequeue: unknown) => Promise<unknown>,
      ) => {
        try {
          const done = await work(tx as never, undefined, async () => {
            seen.push('dequeue')
            return !taken
          })
          seen.push('commit')
          return done
        } catch (error) {
          seen.push('rollback')
          throw error
        }
      },
    } as unknown as ActionDeps
    return { deps, seen, pull, api, restored }
  }

  it('turns auto-merge on again, pinned to the commit that was waiting, and the task keeps waiting', async () => {
    const { deps, seen, pull, restored } = setup({ autoMerge: true })

    await expect(withdrawSendBack(deps, 7)).resolves.toEqual({ decisionId: 9, stage: 'done' })

    expect(seen).toEqual(['dequeue', 'auto-merge on', 'commit'])
    expect(pull).toMatchObject({ autoMerge: true, autoMergeSha: 'abc123' })
    expect(restored[0]).toEqual({ stage: 'done', resolvedSha: null, awaitingCiSha: 'abc123' })
  })

  it('turns it on for an intake that does not say whether the send-back turned it off', async () => {
    const { deps, pull } = setup()

    await withdrawSendBack(deps, 7)

    expect(pull).toMatchObject({ autoMerge: true, autoMergeSha: 'abc123' })
  })

  it('leaves it off when the send-back found it off', async () => {
    const { deps, seen, pull } = setup({ autoMerge: false })

    await withdrawSendBack(deps, 7)

    expect(seen).toEqual(['dequeue', 'commit'])
    expect(pull.autoMerge).toBeFalsy()
  })

  it('refuses, giving nothing back, when GitHub will not turn auto-merge on', async () => {
    const { deps, seen, api, pull } = setup({ autoMerge: true })
    api.fail('enableAutoMerge', githubAnswered(502, 'changing paulo/app#12'))

    await expect(withdrawSendBack(deps, 7)).rejects.toThrow(ActionRefused)

    expect(seen).toEqual(['dequeue', 'auto-merge on', 'rollback'])
    expect(pull.autoMerge).toBeFalsy()
  })

  it('refuses when the pull request is no longer open', async () => {
    const { deps, seen, pull } = setup({ autoMerge: true })
    Object.assign(pull, { state: 'closed', merged: true, mergeCommitSha: 'm1' })

    await expect(withdrawSendBack(deps, 7)).rejects.toThrow(/no longer open/)
    expect(seen).toEqual(['dequeue', 'rollback'])
  })

  it('does not touch auto-merge when the run was already taken', async () => {
    const { deps, seen, pull } = setup({ taken: true, autoMerge: true })

    await expect(withdrawSendBack(deps, 7)).rejects.toThrow(/already started/)
    expect(seen).toEqual(['dequeue', 'rollback'])
    expect(pull.autoMerge).toBeFalsy()
  })
})
