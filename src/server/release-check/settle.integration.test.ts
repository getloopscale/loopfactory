import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  failureSignature,
  ingress,
  task,
  selfDeployAttempt,
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
} from '../db/schema'
import { GuardBlocked } from '../trust/guard'

import {
  endJourney,
  recordReproduction,
  reportFinding,
  settleRound,
  startJourney,
  startRound,
  type NewFinding,
  type SettleDeps,
} from './apply'
import { roundDeps } from './deps'
import { MAX_ISSUES_PER_ROUND, type Severity } from './decide'
import type { Journey } from './journeys'

vi.mock('../panel/deps', () => ({
  actionDeps: () => ({
    github: { installationToken: async () => ({ token: 'test-installation' }) },
  }),
}))
vi.mock('../factory/plan-deps', () => ({ planDeps: () => ({}) }))

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table self_deploy_attempt, release_check_finding, release_check_journey, release_check_round, failure_signature restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const REPO = 'o/factory'
const JOURNEYS: Journey[] = [
  { key: 'release', title: 'Release', steps: ['Ask for a release.'], oracle: 'A tag appears.' },
  { key: 'send-work-back', title: 'Send back', steps: ['Ask.'], oracle: 'It runs again.' },
]

async function round(tag: string, mode: 'trial' | 'auto' = 'auto') {
  const release = { tag, sha: `sha-${tag}`, at: new Date() }
  const started = await startRound(
    getDb(),
    REPO,
    mode,
    { action: 'start', release, skipped: [] },
    JOURNEYS,
  )
  return started!.id
}

/** A fake GitHub: the issues it opened, the closed ones, and every write in order. */
function github() {
  const writes: string[] = []
  const closed = new Set<number>()
  const comments: { id: string; number: number; body: string }[] = []
  const opened: { number: number; title: string; body: string; labels?: string[] }[] = []
  const deps: SettleDeps = {
    botUserId: 42,
    issuesSince: async () => opened.map((issue) => ({ ...issue, authorId: 42 })),
    db: getDb(),
    contains: async () => false,
    issueClosed: async (_repo, number) => closed.has(number),
    ensureLabels: async (_repo, labels) => {
      writes.push(`labels ${labels.map((l) => l.name).join(',')}`)
    },
    openIssue: async (_repo, issue) => {
      const number = 100 + opened.length
      opened.push({ number, ...issue })
      writes.push(`open #${number}`)
      return { number, url: `https://example/${number}` }
    },
    readIssue: async (_repo, number) => opened.find((i) => i.number === number)!,
    updateIssue: async (_repo, number, body) => {
      opened.find((i) => i.number === number)!.body = body
    },
    updateComment: async (_repo, number, id, body) => {
      comments.find((c) => c.number === number && c.id === id)!.body = body
    },
    findComment: async (_repo, number, marker) =>
      comments.find((c) => c.number === number && c.body.endsWith(marker)),
    comment: async (_repo, number, body) => {
      comments.push({ id: String(comments.length + 1), number, body })
      writes.push(`comment #${number}: ${body}`)
    },
    reopenIssue: async (_repo, number) => {
      closed.delete(number)
      writes.push(`reopen #${number}`)
    },
  }
  return { deps, writes, closed, opened, comments }
}

const finding = (title: string, over: Partial<NewFinding> = {}): NewFinding => ({
  source: 'release',
  title,
  severity: 'medium',
  steps: '1. Ask for a release.',
  expected: 'A tag appears.',
  actual: 'No tag appears.',
  ...over,
})

/** A finding of the round that a second agent reproduced. */
async function reproduced(
  roundId: number,
  title: string,
  severity: Severity = 'medium',
  surface = '/repositories',
  source = 'release',
) {
  const reported = await reportFinding(getDb(), roundId, finding(title, { severity, source }))
  await recordReproduction(getDb(), reported, {
    reproduced: true,
    symptom: 'wrong_state_shown',
    surface,
  })
}

async function passAll(roundId: number, failed: string[] = []) {
  for (const journey of JOURNEYS) {
    await startJourney(getDb(), roundId, journey.key)
    await endJourney(getDb(), roundId, journey.key, {
      passed: !failed.includes(journey.key),
      observed: 'seen',
    })
  }
}

const states = async () =>
  (await getDb().select().from(releaseCheckFinding).orderBy(releaseCheckFinding.id)).map((f) => [
    f.state,
    f.issueNumber,
  ])
const roundRow = async (id: number) =>
  (await getDb().select().from(releaseCheckRound).where(eq(releaseCheckRound.id, id)))[0]

describe('a journey of a round', () => {
  it('runs once and ends with what was seen, secrets redacted', async () => {
    const id = await round('v1.0.0')

    expect(await startJourney(getDb(), id, 'release')).toBe(true)
    expect(await startJourney(getDb(), id, 'release')).toBe(false)
    await endJourney(getDb(), id, 'release', {
      passed: false,
      observed: 'the page showed ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    })

    const [row] = await getDb()
      .select()
      .from(releaseCheckJourney)
      .where(eq(releaseCheckJourney.journey, 'release'))
    expect(row.state).toBe('failed')
    expect(row.observed).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
    expect(row.endedAt).not.toBeNull()
  })

  it('refuses to end twice', async () => {
    const id = await round('v1.0.0')
    await endJourney(getDb(), id, 'release', { passed: true, observed: 'ok' })

    await expect(
      endJourney(getDb(), id, 'release', { passed: false, observed: 'no' }),
    ).rejects.toThrow('does not exist or has ended')
  })
})

describe('the second pass over a finding', () => {
  it('moves it once, and refuses a finding that already has a verdict', async () => {
    const id = await round('v1.0.0')
    const reported = await reportFinding(getDb(), id, finding('The tag is missing'))

    expect(await recordReproduction(getDb(), reported, { reproduced: false })).toBe(true)
    expect(await recordReproduction(getDb(), reported, { reproduced: true })).toBe(false)
    expect(await states()).toEqual([['not_reproduced', null]])
  })
})

describe('settling a round', () => {
  it('keeps running while a journey has not ended', async () => {
    const id = await round('v1.0.0')
    const { deps } = github()

    expect((await settleRound(deps, id, { explored: true })).state).toBe('running')
    expect((await roundRow(id)).endedAt).toBeNull()
  })

  it('passes when every journey passed and nothing was found', async () => {
    const id = await round('v1.0.0')
    await passAll(id)
    const { deps, writes } = github()

    expect((await settleRound(deps, id, { explored: true })).state).toBe('passed')
    expect((await roundRow(id)).state).toBe('passed')
    expect(writes).toEqual([])
  })

  it('files a reproduced finding with the factory label and release tag without changing the deployment record', async () => {
    const [deployment] = await getDb()
      .insert(selfDeployAttempt)
      .values({
        tag: 'v1.0.0',
        commitTarget: 'sha-v1.0.0',
        commitAfter: 'sha-v1.0.0',
        mode: 'auto',
        outcome: 'deployed',
        reason: 'healthy',
      })
      .returning()
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'The tag is missing')
    const { deps, opened, writes } = github()

    const settled = await settleRound(deps, id, { explored: true })

    expect(settled).toEqual({ state: 'found', filed: 1, held: 0, duplicate: 0 })
    expect(await getDb().select().from(selfDeployAttempt)).toEqual([deployment])
    expect(writes).toEqual(['labels release-check,bug,factory', 'open #100'])
    expect(opened[0].title).toBe('release: The tag is missing')
    expect(opened[0].labels).toEqual(['release-check', 'bug', 'factory'])
    expect(opened[0].body).toContain('v1.0.0 (`sha-v1.0.0`)')
    expect(opened[0].body).toContain('No secrets in the body.')
    expect(await states()).toEqual([['filed', 100]])
  })

  it('files separate issues for different journeys with the same symptom and page', async () => {
    const id = await round('v1.0.0')
    await passAll(id, ['release', 'send-work-back'])
    await reproduced(id, 'The tag is missing')
    await reproduced(id, 'Old version still shown', 'high', '/repositories', 'send-work-back')
    const { deps, opened, comments } = github()

    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      filed: 2,
      duplicate: 0,
      held: 0,
    })
    expect(opened.map((issue) => issue.title)).toEqual([
      'send-work-back: Old version still shown',
      'release: The tag is missing',
    ])
    expect(comments).toHaveLength(0)
    expect(await states()).toEqual([
      ['filed', 101],
      ['filed', 100],
    ])
  })

  it('files the worst finding with both surfaces when a journey repeats within a round', async () => {
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'The tag is missing')
    await reproduced(id, 'Old version still shown', 'high', '/cockpit')
    const { deps, opened, comments } = github()

    await settleRound(deps, id, { explored: true })

    expect(opened).toHaveLength(1)
    expect(opened[0].title).toBe('release: Old version still shown')
    expect(opened[0].body).toContain('/repositories')
    expect(opened[0].body).toContain('/cockpit')
    expect(comments).toHaveLength(0)
    expect(await states()).toEqual([
      ['duplicate', 100],
      ['filed', 100],
    ])
  })

  it('comments on the open journey issue when the surface changes', async () => {
    const { deps, opened, comments } = github()
    for (const [tag, surface] of [
      ['v1.0.0', '/cockpit'],
      ['v1.1.0', '/tasks/[id]'],
    ]) {
      const id = await round(tag)
      await passAll(id, ['send-work-back'])
      const reported = await reportFinding(
        getDb(),
        id,
        finding('Missing assertion', { source: 'send-work-back' }),
      )
      await recordReproduction(getDb(), reported, {
        reproduced: true,
        symptom: 'other',
        surface,
        evidence: [{ saw: `Assertion missing on ${tag}` }],
      })
      await settleRound(deps, id, { explored: true })
    }

    expect(opened).toHaveLength(1)
    expect(opened[0].body).toContain('/cockpit')
    expect(opened[0].body).toContain('Assertion missing on v1.0.0')
    expect(comments).toHaveLength(1)
    expect(comments[0].number).toBe(opened[0].number)
    expect(comments[0].body).toContain('/tasks/[id]')
    expect(comments[0].body).toContain('Assertion missing on v1.1.0')
    expect(await states()).toEqual([
      ['filed', 100],
      ['duplicate', 100],
    ])
    expect(await getDb().select().from(failureSignature)).toMatchObject([
      { signature: 'release-check:send-work-back:other', issueNumber: 100 },
    ])
  })

  it('files nothing for a finding nobody reproduced, and the round still ends', async () => {
    const id = await round('v1.0.0')
    await passAll(id)
    const reported = await reportFinding(getDb(), id, finding('A flicker'))
    await recordReproduction(getDb(), reported, { reproduced: false })
    const { deps, writes } = github()

    expect((await settleRound(deps, id, { explored: true })).state).toBe('passed')
    expect(writes).toEqual([])
  })

  it('writes nothing to GitHub in trial and holds the finding for the owner', async () => {
    const id = await round('v1.0.0', 'trial')
    await passAll(id)
    await reproduced(id, 'The tag is missing')
    const { deps, writes } = github()

    const settled = await settleRound(deps, id, { explored: true })

    expect(settled).toEqual({ state: 'found', filed: 0, held: 1, duplicate: 0 })
    expect(writes).toEqual([])
  })

  it('files the worst five and holds the rest', async () => {
    const id = await round('v1.0.0')
    await passAll(id)
    await reproduced(id, 'A typo', 'low')
    for (let n = 0; n < MAX_ISSUES_PER_ROUND; n++)
      await reproduced(id, `Broken ${n}`, 'high', `/page-${n}`, 'explorer')
    const { deps, opened } = github()

    const settled = await settleRound(deps, id, { explored: true })

    expect(settled).toMatchObject({ filed: MAX_ISSUES_PER_ROUND, held: 1 })
    expect(opened.map((issue) => issue.title)).not.toContain('release: A typo')
    expect((await states())[0]).toEqual(['held', null])
  })

  it.each(['open', 'closed'])(
    'recovers a filing in state %s through the production reader and counts it against the filing quota',
    async (state) => {
      const id = await round('v1.0.0')
      await passAll(id)
      await reproduced(id, 'Lost response', 'low')
      const { deps, opened } = github()
      await expect(
        settleRound(
          {
            ...deps,
            openIssue: async (repo, issue) => {
              await deps.openIssue(repo, issue)
              throw new Error('lost response')
            },
          },
          id,
          { explored: true },
        ),
      ).rejects.toThrow('lost response')
      if (state === 'open')
        await getDb()
          .insert(failureSignature)
          .values({ repository: REPO, signature: 'release-check:release:wrong_state_shown' })
      for (let i = 0; i < MAX_ISSUES_PER_ROUND; i++)
        await reproduced(id, 'New blocker', 'blocker', '/new-' + i, 'explorer')
      const addition =
        state === 'open'
          ? '## Acceptance (drafted by the factory)\n- Keep the task'
          : '## Scope decision (2026-12-24)\nKeep the task'
      opened[0].body += '\n\n' + addition
      const wire = {
        ...opened[0],
        labels: [],
        state,
        user: { id: 42 },
        created_at: new Date().toISOString(),
      }
      const fetcher = vi.fn(async (input: string, init: RequestInit) => {
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-installation')
        const url = new URL(input)
        if (state === 'closed' && url.searchParams.get('state') === 'open') return Response.json([])
        return Response.json([
          {
            ...wire,
            number: 98,
            body: wire.body.replace('<!-- release-check-filing:', '> <!-- release-check-filing:'),
          },
          { ...wire, number: 99, user: { id: 7 } },
          wire,
        ])
      })
      vi.stubGlobal('fetch', fetcher)
      try {
        const real = roundDeps(
          {
            FACTORY_RELEASE_CHECK_STAGING_URL: 'https://staging.example',
            FACTORY_RELEASE_CHECK_STAGING_KEY: 'test',
            GITHUB_APP_BOT_USER_ID: '42',
          },
          id,
        )
        const result = await settleRound(
          { ...deps, botUserId: real.botUserId, issuesSince: real.issuesSince },
          id,
          { explored: true },
        )
        expect(result).toMatchObject({ state: 'found', filed: MAX_ISSUES_PER_ROUND, held: 1 })
        expect((await states())[0]).toEqual(['filed', 100])
        expect(opened).toHaveLength(MAX_ISSUES_PER_ROUND)
        expect(opened[0].body).toContain(addition)
        expect(fetcher.mock.calls[0][0]).toContain('state=all')
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it('files nothing twice when it runs again', async () => {
    const id = await round('v1.0.0')
    await passAll(id)
    await reproduced(id, 'The tag is missing')
    const { deps, opened } = github()

    await settleRound(deps, id, { explored: true })
    await settleRound(deps, id, { explored: true })

    expect(opened).toHaveLength(1)
  })

  it('leaves the finding reproduced when GitHub refuses the issue, so the next pass files it', async () => {
    const id = await round('v1.0.0')
    await passAll(id)
    await reproduced(id, 'The tag is missing')
    const { deps, opened } = github()
    const refusing = {
      ...deps,
      openIssue: async () => {
        throw new Error('GitHub answered 403')
      },
    }

    await expect(settleRound(refusing, id, { explored: true })).rejects.toThrow('403')
    expect(await states()).toEqual([['reproduced', null]])
    expect((await settleRound(deps, id, { explored: true })).filed).toBe(1)
    expect(opened).toHaveLength(1)
  })
})

describe('a later round and the findings filed before it', () => {
  /** A first round that filed one finding as #100, ended. */
  async function filedOnce() {
    const first = await round('v1.0.0')
    await passAll(first)
    await reproduced(first, 'The tag is missing')
    const hub = github()
    await settleRound(hub.deps, first, { explored: true })
    hub.writes.length = 0
    return hub
  }

  async function recordFix(deps: SettleDeps) {
    await getPool().query('truncate table ingress, task restart identity cascade')
    const [delivery] = await getDb()
      .insert(ingress)
      .values({
        deliveryId: 'fix',
        event: 'issues',
        payload: {},
        outcome: 'task_created',
        code: 'test',
        reason: 'test',
      })
      .returning()
    await getDb().insert(task).values({
      ingressId: delivery.id,
      repository: REPO,
      issueNumber: 100,
      issueTitle: 'The tag is missing',
      mergedSha: 'fix',
    })
    deps.contains = async (_, __, ancestor) => ancestor === 'fix'
  }

  async function verifyFix(deps: SettleDeps, id: number) {
    await recordFix(deps)
    await settleRound(deps, id, {
      explored: true,
      verify: async () => ({ result: 'expected', observed: 'A tag appears.', evidence: [] }),
    })
  }

  async function secondFinding(id: number, surface: string, source = 'release') {
    const second = await reportFinding(getDb(), id, finding('Old version', { source }))
    await recordReproduction(getDb(), second, {
      reproduced: true,
      symptom: 'wrong_state_shown',
      surface,
      evidence: [{ saw: 'Second finding evidence' }],
    })
  }

  it.each(['verified', 'reopened'] as const)(
    'keeps the creator’s quota and evidence after a later round marked its issue %s',
    async (state) => {
      const { deps, closed, opened } = github()
      const old = await round('v1.0.0')
      await passAll(old)
      await reproduced(old, 'Original')
      for (let i = 1; i < MAX_ISSUES_PER_ROUND; i++)
        await reproduced(old, 'Other', 'medium', '/other-' + i, 'explorer')
      await settleRound(deps, old, { explored: false })
      await reproduced(old, 'Over quota', 'blocker', '/extra', 'explorer')
      await getDb().update(releaseCheckRound).set({ state: 'incomplete', endedAt: new Date() })
      closed.add(100)
      const next = await round('v1.1.0')
      await passAll(next)
      if (state === 'reopened') {
        await recordFix(deps)
        await reproduced(next, 'Still missing')
        await settleRound(deps, next, { explored: true })
      } else await verifyFix(deps, next)
      expect((await states())[0]).toEqual([state, 100])

      const resumed = await settleRound(deps, old, { explored: false })
      expect(opened).toHaveLength(MAX_ISSUES_PER_ROUND)
      expect(resumed).toMatchObject({ state: 'incomplete', filed: MAX_ISSUES_PER_ROUND, held: 1 })
      await secondFinding(old, '/repositories')
      expect(await settleRound(deps, old, { explored: false })).toMatchObject({
        filed: MAX_ISSUES_PER_ROUND,
        duplicate: 1,
        held: 1,
      })
      expect((await states()).at(-1)).toEqual(['duplicate', 100])
      expect(opened[0].body).toContain('Second finding evidence')
      expect(opened[0].body).toContain('No tag appears.')
    },
  )

  it.each(['blocked', 'incomplete'] as const)(
    'retries only the outstanding recurrence when a round ends %s',
    async (state) => {
      const { deps, closed, writes, opened } = await filedOnce()
      await recordFix(deps)
      const id = await round('v1.1.0')
      await passAll(id)
      await reproduced(id, 'Still missing')
      closed.add(100)
      const refusing = {
        ...deps,
        reopenIssue: async () => {
          throw new Error('reopen unavailable')
        },
      }
      if (state === 'incomplete')
        await expect(settleRound(refusing, id, { explored: true })).rejects.toThrow(
          'reopen unavailable',
        )
      await getDb()
        .update(releaseCheckRound)
        .set({ state, endedAt: new Date() })
        .where(eq(releaseCheckRound.id, id))
      await expect(settleRound(refusing, id, { explored: false })).rejects.toThrow(
        'reopen unavailable',
      )
      expect((await states()).at(-1)).toEqual(['reproduced', null])
      expect(await settleRound(deps, id, { explored: false })).toMatchObject({
        state,
        duplicate: 1,
      })
      expect(closed.has(100)).toBe(false)
      expect(opened).toHaveLength(1)
      expect(writes).toEqual(['reopen #100', expect.stringContaining('comment #100:')])
      expect(await states()).toEqual([
        ['reopened', 100],
        ['duplicate', 100],
      ])
    },
  )

  it('reopens the issue when an earlier verification commits during the recovery read', async () => {
    const { deps, closed, writes } = await filedOnce()
    await recordFix(deps)
    const clean = await round('v1.1.0')
    await passAll(clean)
    await getDb()
      .update(releaseCheckRound)
      .set({ state: 'incomplete' })
      .where(eq(releaseCheckRound.id, clean))
    const recovery = await round('v1.2.0')
    await reproduced(recovery, 'Still missing')
    await getDb()
      .update(releaseCheckRound)
      .set({ state: 'blocked' })
      .where(eq(releaseCheckRound.id, recovery))
    closed.add(100)
    await settleRound(
      {
        ...deps,
        issueClosed: async () => {
          // A verification which read the creator before expiry commits while GitHub answers.
          await getDb()
            .update(releaseCheckFinding)
            .set({ state: 'verified', checkedRoundId: clean })
            .where(eq(releaseCheckFinding.issueNumber, 100))
          return true
        },
      },
      recovery,
      { explored: false },
    )
    expect(writes).toEqual(['reopen #100', expect.stringContaining('comment #100:')])
    expect(await states()).toEqual([
      ['reopened', 100],
      ['duplicate', 100],
    ])
  })

  it('never reopens a recurrence superseded by a newer clean verification', async () => {
    const { deps, closed, writes } = await filedOnce()
    const old = await round('v1.1.0')
    await reproduced(old, 'Earlier recurrence')
    await getDb()
      .update(releaseCheckRound)
      .set({ state: 'incomplete', endedAt: new Date() })
      .where(eq(releaseCheckRound.id, old))
    closed.add(100)
    const next = await round('v1.2.0')
    await passAll(next)
    await verifyFix(deps, next)
    await settleRound(deps, old, { explored: false })
    expect(await states()).toEqual([
      ['verified', 100],
      ['duplicate', 100],
    ])
    expect(writes).not.toContain('reopen #100')
  })

  it('adds a finding reproduced while the issue was opening to the same report', async () => {
    const { deps, opened, comments } = github()
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'First finding')
    const overlapping = {
      ...deps,
      openIssue: async (...args: Parameters<SettleDeps['openIssue']>) => {
        const created = await deps.openIssue(...args)
        await secondFinding(id, '/tasks/[id]')
        return created
      },
    }
    await settleRound(overlapping, id, { explored: true })
    expect(opened).toHaveLength(1)
    expect(comments).toHaveLength(0)
    expect(opened[0].body).toContain('`release`')
    expect(opened[0].body).toContain('/tasks/[id]')
    expect(opened[0].body).toContain('No tag appears.')
    expect(opened[0].body).toContain('Second finding evidence')
    expect(await states()).toEqual([
      ['filed', 100],
      ['duplicate', 100],
    ])
  })

  it('keeps both findings when a stale delivery recovers the creator’s claim before it settles', async () => {
    const { deps, opened, comments } = await filedOnce()
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'First finding', 'medium', '/health', 'explorer')

    // Pause the older delivery after it read only the first finding. The newer delivery
    // opens the issue with both, then yields to the older one after its first transaction.
    let resume!: () => void
    const claimed = new Promise<void>((resolve) => {
      resume = resolve
    })
    const creator = getDb()
    const transact = creator.transaction.bind(creator)
    let newer!: Promise<unknown>
    const older = settleRound(
      {
        ...deps,
        issueClosed: async () => {
          await secondFinding(id, '/health', 'explorer')
          newer = settleRound({ ...deps, db: creator }, id, { explored: true })
          await Promise.race([claimed, newer])
          return false
        },
      },
      id,
      { explored: true },
    )
    creator.transaction = async (work, config) => {
      const result = await transact(work, config)
      resume()
      await older
      return result
    }
    await older
    await newer
    expect(opened).toHaveLength(2)
    expect(comments).toHaveLength(0)
    expect(opened[1].body).toContain('`explorer`')
    expect(opened[1].body).toContain('/health')
    expect(opened[1].body).toContain('No tag appears.')
    expect(opened[1].body).toContain('Second finding evidence')
    expect(await states()).toEqual([
      ['filed', 100],
      ['filed', 101],
      ['duplicate', 101],
    ])
  })

  it('keeps every finding when a stale delivery finds a comment whose acknowledgement was lost', async () => {
    const { deps, comments } = await filedOnce()
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'First finding')
    const older = {
      ...deps,
      issueClosed: vi.fn(deps.issueClosed).mockImplementationOnce(async () => {
        await secondFinding(id, '/tasks/[id]')
        const lost = {
          ...deps,
          comment: async (...args: Parameters<SettleDeps['comment']>) => {
            await deps.comment(...args)
            throw new Error('lost acknowledgement')
          },
        }
        await expect(settleRound(lost, id, { explored: true })).rejects.toThrow(
          'lost acknowledgement',
        )
        return false
      }),
    }
    await settleRound(older, id, { explored: true })
    expect(comments).toHaveLength(1)
    expect(comments[0].body).toContain('`release`')
    expect(comments[0].body).toContain('/tasks/[id]')
    expect(comments[0].body).toContain('No tag appears.')
    expect(comments[0].body).toContain('Second finding evidence')
    expect(await states()).toEqual([
      ['filed', 100],
      ['duplicate', 100],
      ['duplicate', 100],
    ])
  })

  it('leaves a closed finding filed when only its journey passed', async () => {
    const { deps, closed, writes } = await filedOnce()
    closed.add(100)
    const second = await round('v1.1.0')
    await passAll(second)

    expect((await settleRound(deps, second, { explored: true })).state).toBe('passed')

    expect(await states()).toEqual([['filed', 100]])
    expect(writes).toEqual([])
  })

  it('leaves it filed while its issue is open', async () => {
    const { deps, writes } = await filedOnce()
    const second = await round('v1.1.0')
    await passAll(second)

    await settleRound(deps, second, { explored: true })

    expect(await states()).toEqual([['filed', 100]])
    expect(writes).toEqual([])
  })

  it('comments once per later round on the open issue with fresh evidence from both pages', async () => {
    const { deps, writes, opened } = await filedOnce()
    for (const tag of ['v1.1.0', 'v1.2.0']) {
      const id = await round(tag)
      await passAll(id, ['release'])
      await reproduced(id, 'Still no new tag')
      const second = await reportFinding(getDb(), id, finding('Version did not change'))
      await recordReproduction(getDb(), second, {
        reproduced: true,
        symptom: 'wrong_state_shown',
        surface: '/tasks/[id]',
        evidence: [{ saw: `Old version on ${tag}` }],
      })
      expect(await settleRound(deps, id, { explored: true })).toMatchObject({
        filed: 0,
        duplicate: 2,
      })
      await settleRound(deps, id, { explored: true })
      expect(writes).toHaveLength(1)
      const [comment] = writes.splice(0)
      expect(comment).toContain(`comment #100: Release check round ${id}`)
      expect(comment).toContain('Old version on ' + tag)
      expect(comment).toContain('/repositories')
      expect(comment).toContain('/tasks/[id]')
      expect(comment).not.toContain('reopened')
    }
    expect(opened).toHaveLength(1)
    expect(await states()).toEqual([['filed', 100], ...Array(4).fill(['duplicate', 100])])
  })

  it('does not repeat a successful comment when a later filing fails and the journey repeats', async () => {
    const { deps, writes, opened, comments } = await filedOnce()
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Old tag')
    await reproduced(id, 'Another page', 'low', '/health', 'explorer')
    const refusing = {
      ...deps,
      openIssue: async () => {
        throw new Error('GitHub answered 503')
      },
    }
    await expect(settleRound(refusing, id, { explored: true })).rejects.toThrow('503')
    expect(writes.filter((w) => w.startsWith('comment'))).toHaveLength(1)
    const fresh = await reportFinding(getDb(), id, finding('Still on the old version'))
    await recordReproduction(getDb(), fresh, {
      reproduced: true,
      symptom: 'wrong_state_shown',
      surface: '/repositories',
      evidence: [{ saw: 'Confirmed v0' }],
    })
    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      duplicate: 2,
      filed: 1,
    })
    expect(writes.filter((w) => w.startsWith('comment'))).toHaveLength(1)
    expect(comments).toHaveLength(1)
    expect(comments[0].body).toContain('`release`')
    expect(comments[0].body).toContain('Confirmed v0')
    expect(comments[0].body).toContain('No tag appears.')
    expect(opened).toHaveLength(2)
  })

  it('publishes locally retained evidence once when the issue opens and more evidence arrives', async () => {
    const { deps, closed, comments } = await filedOnce()
    await recordFix(deps)
    deps.contains = async () => false
    const id = await round('v1.1.0')
    await passAll(id)
    closed.add(100)
    await reproduced(id, 'Missing')
    await settleRound(deps, id, { explored: false })
    expect(comments).toEqual([])

    closed.delete(100)
    await secondFinding(id, '/tasks/[id]')
    await settleRound(deps, id, { explored: false })
    expect(comments).toHaveLength(1)
    expect(comments[0].body).toContain('/repositories')
    expect(comments[0].body).toContain('Second finding evidence')

    // A published comment must still be recovered, even with an earlier local duplicate.
    await reproduced(id, 'Still missing')
    await expect(
      settleRound({ ...deps, findComment: async () => undefined }, id, { explored: true }),
    ).rejects.toThrow('comment')
    expect((await states()).at(-1)).toEqual(['reproduced', null])
    await settleRound(deps, id, { explored: true })
    expect(comments).toHaveLength(1)
    expect((await states()).at(-1)).toEqual(['duplicate', 100])
  })

  it('leaves new evidence pending when the existing comment cannot be found', async () => {
    const { deps, comments } = await filedOnce()
    const id = await round('v1.1.0')
    await passAll(id)
    await reproduced(id, 'Missing')
    await settleRound(deps, id, { explored: false })
    await reproduced(id, 'Still missing')
    await expect(
      settleRound({ ...deps, findComment: async () => undefined }, id, { explored: true }),
    ).rejects.toThrow('comment')
    expect(comments).toHaveLength(1)
    expect((await states()).at(-1)).toEqual(['reproduced', null])
    await settleRound(deps, id, { explored: true })
    expect(comments).toHaveLength(1)
  })

  it('recognizes a comment GitHub accepted before the transaction rolled back', async () => {
    const { deps, writes } = await filedOnce()
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Still missing')
    const lost = {
      ...deps,
      comment: async (...args: Parameters<SettleDeps['comment']>) => {
        await deps.comment(...args)
        throw new Error('lost acknowledgement')
      },
    }
    await expect(settleRound(lost, id, { explored: true })).rejects.toThrow('lost acknowledgement')
    expect((await settleRound(deps, id, { explored: true })).duplicate).toBe(1)
    expect(writes).toEqual([expect.stringContaining('comment #100:')])
  })

  it('recovers the last claim even when an overlapping delivery already decided to hold it', async () => {
    const { deps, opened } = github()
    const id = await round('v1.0.0')
    await passAll(id)
    for (let i = 0; i < 4; i++) await reproduced(id, 'Broken', 'medium', `/page-${i}`, 'explorer')
    await settleRound(deps, id, { explored: false })
    await reproduced(id, 'Fifth', 'low')
    await reproduced(id, 'New blocker', 'blocker', '/chat', 'explorer')

    // The worker that saw only the low severity finding completed its claim while this
    // delivery was waiting to lock the round for the blocker.
    const db = getDb()
    const transact = db.transaction.bind(db)
    db.transaction = async (work, config) => {
      db.transaction = transact
      opened.push({ number: 104, title: 'Fifth', body: 'Original report' })
      await getDb().insert(failureSignature).values({
        repository: REPO,
        signature: 'release-check:release:wrong_state_shown',
        issueNumber: 104,
      })
      return transact(work, config)
    }
    await settleRound({ ...deps, db }, id, { explored: true })
    expect(opened).toHaveLength(5)
    expect((await states()).slice(-2)).toEqual([
      ['filed', 104],
      ['held', null],
    ])
    expect(opened[4].body).toContain('No tag appears.')
  })

  it('checks for another delivery taking the last slot after the initial decision', async () => {
    const { deps, opened } = github()
    const id = await round('v1.0.0')
    await passAll(id)
    for (let i = 0; i < 3; i++) await reproduced(id, 'Broken', 'medium', `/page-${i}`, 'explorer')
    await settleRound(deps, id, { explored: false })
    await reproduced(id, 'Fourth', 'high', '/chat', 'explorer')
    await reproduced(id, 'Too late', 'low', '/health', 'explorer')
    const overlapping = {
      ...deps,
      openIssue: async (...args: Parameters<SettleDeps['openIssue']>) => {
        const issue = await deps.openIssue(...args)
        if (issue.number === 103) {
          await reproduced(id, 'Fifth', 'blocker')
          opened.push({ number: 104, title: 'Fifth', body: 'Original report' })
          await getDb().insert(failureSignature).values({
            repository: REPO,
            signature: 'release-check:release:wrong_state_shown',
            issueNumber: 104,
          })
        }
        return issue
      },
    }
    await settleRound(overlapping, id, { explored: false })
    await settleRound(deps, id, { explored: true })
    expect(opened).toHaveLength(5)
    expect((await states()).slice(-2)).toEqual([
      ['held', null],
      ['filed', 104],
    ])
  })

  it.each(['issue', 'comment'] as const)(
    'retries a failed edit of the existing %s with the late evidence',
    async (kind) => {
      const hub = kind === 'issue' ? github() : await filedOnce()
      const { deps, opened, comments } = hub
      const id = await round('v1.1.0')
      await passAll(id)
      await reproduced(id, 'Old tag')
      await settleRound(deps, id, { explored: false })
      const fresh = await reportFinding(
        getDb(),
        id,
        finding('Another observation', { actual: 'Late observation' }),
      )
      await recordReproduction(getDb(), fresh, {
        reproduced: true,
        symptom: 'wrong_state_shown',
        surface: '/repositories',
      })
      const refuse = async () => {
        throw new Error('edit failed')
      }
      await expect(
        settleRound({ ...deps, updateIssue: refuse, updateComment: refuse }, id, {
          explored: true,
        }),
      ).rejects.toThrow('edit failed')
      expect((await states()).at(-1)).toEqual(['reproduced', null])
      await settleRound(deps, id, { explored: true })
      const reports = kind === 'issue' ? opened : comments
      expect(reports).toHaveLength(1)
      expect(reports[0].body).toContain('Late observation')
      expect(reports[0].body).toContain('No tag appears.')
    },
  )

  it('counts a fifth completed claim before allocating a slot to a new blocker', async () => {
    const { deps, opened, writes } = github()
    const id = await round('v1.0.0')
    await passAll(id)
    for (let i = 0; i < 4; i++) await reproduced(id, 'Broken', 'medium', `/page-${i}`, 'explorer')
    await settleRound(deps, id, { explored: false })
    await reproduced(id, 'Fifth', 'low')
    opened.push({ number: 104, title: 'Fifth', body: 'Original report' })
    await getDb().insert(failureSignature).values({
      repository: REPO,
      signature: 'release-check:release:wrong_state_shown',
      issueNumber: 104,
    })
    await reproduced(id, 'New blocker', 'blocker', '/chat', 'explorer')
    writes.length = 0
    await settleRound(deps, id, { explored: true })
    expect(opened).toHaveLength(5)
    expect(await states()).toEqual([
      ['filed', 100],
      ['filed', 101],
      ['filed', 102],
      ['filed', 103],
      ['filed', 104],
      ['held', null],
    ])
    expect(writes).toEqual([])
  })

  it('recovers an issue filed this round before the finding update committed without commenting', async () => {
    const { deps, writes, opened } = github()
    opened.push({ number: 100, title: 'Missing', body: 'Original report' })
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Missing')
    await getDb().insert(failureSignature).values({
      repository: REPO,
      signature: 'release-check:release:wrong_state_shown',
      issueNumber: 100,
    })
    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      filed: 1,
      duplicate: 0,
    })
    expect(await states()).toEqual([['filed', 100]])
    expect(writes).toEqual([])
  })

  it('links fresh findings to an issue already filed this round without a recurrence comment', async () => {
    const { deps, writes, opened } = github()
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Missing')
    await settleRound(deps, id, { explored: false })
    opened[0].body += '\nOwner note'
    const fresh = await reportFinding(getDb(), id, finding('Same problem'))
    await recordReproduction(getDb(), fresh, {
      reproduced: true,
      symptom: 'wrong_state_shown',
      surface: '/tasks/[id]',
      evidence: [{ saw: 'New evidence from task page' }],
    })
    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      filed: 1,
      duplicate: 1,
    })
    expect(opened).toHaveLength(1)
    expect(opened[0].body).toContain('`release`')
    expect(opened[0].body).toContain('/tasks/[id]')
    expect(opened[0].body).toContain('New evidence from task page')
    expect(opened[0].body).toContain('Owner note')
    expect(await states()).toEqual([
      ['filed', 100],
      ['duplicate', 100],
    ])
    expect(writes).toEqual(['labels release-check,bug,factory', 'open #100'])
  })

  it('reopens once each round even when closed again before a clean round', async () => {
    const { deps, closed, writes, opened } = await filedOnce()
    await recordFix(deps)
    for (const tag of ['v1.1.0', 'v1.2.0']) {
      closed.add(100)
      const id = await round(tag)
      await passAll(id, ['release'])
      await reproduced(id, 'Still missing')
      await settleRound(deps, id, { explored: false })
      expect(closed.has(100)).toBe(false)
      await reproduced(id, 'Explorer sees it too')
      await settleRound(deps, id, { explored: true })
      expect(writes.filter((w) => w === 'reopen #100')).toHaveLength(1)
      expect(writes.filter((w) => w.startsWith('comment #100:'))).toHaveLength(1)
      writes.length = 0
    }
    expect(opened).toHaveLength(1)
  })

  it('remembers a successful reopen when its evidence comment needs a retry', async () => {
    const { deps, closed, writes } = await filedOnce()
    await recordFix(deps)
    closed.add(100)
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Still missing')
    const refusing = {
      ...deps,
      comment: async () => {
        throw new Error('503')
      },
    }
    await expect(settleRound(refusing, id, { explored: true })).rejects.toThrow('503')
    expect(await states()).toEqual([
      ['reopened', 100],
      ['reproduced', null],
    ])
    await settleRound(deps, id, { explored: true })
    expect(writes).toEqual(['reopen #100', expect.stringContaining('comment #100:')])
  })

  it('retries a failed reopen without losing the reproduced finding', async () => {
    const { deps, closed, writes } = await filedOnce()
    await recordFix(deps)
    closed.add(100)
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Still missing')
    await expect(
      settleRound(
        {
          ...deps,
          reopenIssue: async () => {
            throw new Error('503')
          },
        },
        id,
        { explored: true },
      ),
    ).rejects.toThrow('503')
    await settleRound(deps, id, { explored: true })
    expect(closed.has(100)).toBe(false)
    expect(writes.filter((w) => w.startsWith('comment'))).toHaveLength(1)
  })

  it('keeps the recurrence ready for another pass if the comment failed', async () => {
    const { deps, writes, opened } = await filedOnce()
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Still missing')
    const refusing = {
      ...deps,
      comment: async () => {
        throw new Error('GitHub answered 503')
      },
    }

    await expect(settleRound(refusing, id, { explored: true })).rejects.toThrow('503')
    expect(await states()).toEqual([
      ['filed', 100],
      ['reproduced', null],
    ])
    expect((await settleRound(deps, id, { explored: true })).duplicate).toBe(1)
    expect(writes).toEqual([expect.stringContaining('comment #100:')])
    expect(opened).toHaveLength(1)
  })

  it.each([false, true])(
    'leaves the issue alone if it closes during comment lookup (existing comment: %s)',
    async (existing) => {
      const { deps, closed, comments } = await filedOnce()
      await recordFix(deps)
      deps.contains = async () => false
      const id = await round('v1.1.0')
      await passAll(id)
      if (existing) {
        await reproduced(id, 'Missing')
        await settleRound(deps, id, { explored: false })
      }
      const before = structuredClone(comments)
      await secondFinding(id, '/tasks/[id]')
      const lookup = deps.findComment
      deps.findComment = async (...args) => {
        closed.add(100)
        return lookup(...args)
      }
      await settleRound(deps, id, { explored: true })
      expect(comments).toEqual(before)
      expect((await states()).at(-1)).toEqual(['duplicate', 100])
    },
  )

  it('checks the resolved issue again if it closed during filing recovery', async () => {
    const { deps, closed, writes } = await filedOnce()
    await recordFix(deps)
    deps.contains = async () => false
    const id = await round('v1.1.0')
    await passAll(id)
    await reproduced(id, 'Missing')
    const issueClosed = deps.issueClosed
    deps.issueClosed = async (...args) => {
      const result = await issueClosed(...args)
      closed.add(100)
      return result
    }
    await settleRound(deps, id, { explored: true })
    expect(writes).toEqual([])
    expect((await states()).at(-1)).toEqual(['duplicate', 100])
  })

  it('keeps a reproduced issue closed without comment when the release lacks its fix', async () => {
    const { deps, closed, writes } = await filedOnce()
    await recordFix(deps)
    deps.contains = async () => false
    closed.add(100)
    const second = await round('v1.1.0')
    await passAll(second)
    await reproduced(second, 'The tag is missing')

    await settleRound(deps, second, { explored: true })

    expect(closed.has(100)).toBe(true)
    expect(writes).toEqual([])
    expect(await states()).toEqual([
      ['filed', 100],
      ['duplicate', 100],
    ])
  })

  it('reopens the closed issue of a finding it reproduced again, and opens no second issue', async () => {
    const { deps, closed, writes, opened } = await filedOnce()
    await recordFix(deps)
    closed.add(100)
    const second = await round('v1.1.0')
    await passAll(second, ['release'])
    await reproduced(second, 'The tag is missing')

    await settleRound(deps, second, { explored: true })

    expect(await states()).toEqual([
      ['reopened', 100],
      ['duplicate', 100],
    ])
    expect(opened).toHaveLength(1)
    expect(writes).toEqual(['reopen #100', expect.stringMatching(/^comment #100: .*reproduced/)])
  })

  it('does not verify a finding whose journey failed before reaching it', async () => {
    const { deps, closed } = await filedOnce()
    closed.add(100)
    const second = await round('v1.1.0')
    await passAll(second, ['release'])

    await settleRound(deps, second, { explored: true })

    expect(await states()).toEqual([['filed', 100]])
  })
})

it.each(['', "## Factory's design decision (2026-12-24)", 'Blocked by #123'])(
  'recovers a competing delivery’s lost issue after the round lock with appended text "%s"',
  async (addition) => {
    const id = await round('v1.0.0')
    await passAll(id)
    await reproduced(id, 'Lost acknowledgement')
    const { deps, opened } = github()
    const db = getDb()
    const transact = db.transaction.bind(db)
    db.transaction = async (work, config) => {
      db.transaction = transact
      await expect(
        settleRound(
          {
            ...deps,
            openIssue: async (...args) => {
              await deps.openIssue(...args)
              throw new Error('response lost')
            },
          },
          id,
          { explored: true },
        ),
      ).rejects.toThrow('response lost')
      if (addition) opened[0].body = (opened[0].body + '\n\n' + addition).replaceAll('\n', '\r\n')
      return transact(work, config)
    }
    const result = await settleRound({ ...deps, db }, id, { explored: true })
    expect(result).toMatchObject({ state: 'found', filed: 1 })
    expect(opened).toHaveLength(1)
    expect(await states()).toEqual([['filed', 100]])
  },
)

it.each([
  { lost: true, closeNewer: false },
  { lost: false, closeNewer: false },
  { lost: false, closeNewer: true },
])(
  'charges the shared issue only to its creating round after expiry (lost create: $lost, closed: $closeNewer)',
  async ({ lost, closeNewer }) => {
    const old = await round('v1.0.0')
    await passAll(old)
    await reproduced(old, 'Earlier')
    const { deps, opened, comments, closed } = github()
    const first = await roundRow(old)
    if (lost) {
      await expect(
        settleRound(
          {
            ...deps,
            openIssue: async (...args) => {
              await deps.openIssue(...args)
              throw new Error('response lost')
            },
          },
          old,
          { explored: true },
        ),
      ).rejects.toThrow('response lost')
      deps.issuesSince = async (_, since) =>
        opened
          .filter((issue) => issue.number !== 100 || since <= first.startedAt)
          .map((issue) => ({ ...issue, authorId: 42 }))
    }
    await getDb()
      .update(releaseCheckRound)
      .set({ state: 'incomplete', endedAt: new Date() })
      .where(eq(releaseCheckRound.id, old))
    const next = await round('v1.1.0')
    await passAll(next)
    await reproduced(next, 'Later')
    for (let i = 0; i < MAX_ISSUES_PER_ROUND; i++) {
      await reproduced(old, 'Old only', 'low', '/old-' + i, 'explorer')
      await reproduced(next, 'New only', 'low', '/new-' + i, 'explorer')
    }
    const newer = await settleRound(deps, next, { explored: true })
    if (closeNewer) closed.add(100)
    const older = await settleRound(deps, old, { explored: false })
    expect(newer).toMatchObject({
      filed: MAX_ISSUES_PER_ROUND,
      duplicate: Number(lost),
      held: Number(!lost),
    })
    expect(older).toMatchObject({
      filed: MAX_ISSUES_PER_ROUND,
      duplicate: Number(!lost),
      held: Number(lost),
    })
    expect(opened).toHaveLength(2 * MAX_ISSUES_PER_ROUND)
    expect(closed.has(100)).toBe(closeNewer)
    expect(comments).toHaveLength(closeNewer ? 0 : 1)
    expect((await states()).slice(0, 2)).toEqual(
      lost
        ? [
            ['filed', 100],
            ['duplicate', 100],
          ]
        : [
            ['duplicate', 100],
            ['filed', 100],
          ],
    )
  },
)

it('links an expired round as a duplicate without rewriting an unmarked issue shared with a newer round', async () => {
  const old = await round('v1.0.0')
  await reproduced(old, 'Earlier')
  await getDb()
    .update(releaseCheckRound)
    .set({ state: 'incomplete', endedAt: new Date() })
    .where(eq(releaseCheckRound.id, old))
  const next = await round('v1.1.0')
  await reproduced(next, 'Later')
  const { deps, opened, closed, writes } = github()
  closed.add(100)
  opened.push({ number: 100, title: 'Later', body: 'Original report' })
  await getDb().insert(failureSignature).values({
    repository: REPO,
    signature: 'release-check:release:wrong_state_shown',
    issueNumber: 100,
  })
  expect(await settleRound(deps, old, { explored: false })).toMatchObject({
    filed: 0,
    duplicate: 1,
  })
  expect(opened[0].body).toBe('Original report')
  expect(writes).toEqual([])
})

it.each([false, true])(
  'remembers the creating round after the marker disappears (issue number already saved: %s)',
  async (saved) => {
    const old = await round('v1.0.0')
    await reproduced(old, 'Original')
    const { deps, opened } = github()
    await expect(
      settleRound(
        {
          ...deps,
          openIssue: async (...args) => {
            await deps.openIssue(...args)
            throw new Error('lost')
          },
        },
        old,
        { explored: false },
      ),
    ).rejects.toThrow('lost')
    await getDb().update(releaseCheckRound).set({ state: 'incomplete', endedAt: new Date() })
    const next = await round('v1.1.0')
    // An expired delivery can finish fileOnce while its successor is active.
    if (saved)
      await getDb().insert(failureSignature).values({
        repository: REPO,
        signature: 'release-check:release:wrong_state_shown',
        issueNumber: 100,
      })
    await reproduced(next, 'Duplicate')
    expect(await settleRound(deps, next, { explored: false })).toMatchObject({ duplicate: 1 })
    opened[0].body = 'Owner edit'
    expect(await settleRound(deps, old, { explored: false })).toMatchObject({
      filed: 1,
      duplicate: 0,
    })
    expect(opened).toHaveLength(1)
  },
)

it('retains a recovered issue when the original creator gives back its claim after recovery', async () => {
  const old = await round('v1.0.0')
  await reproduced(old, 'Original')
  const { deps, opened } = github()
  await getDb().update(releaseCheckRound).set({ state: 'incomplete', endedAt: new Date() })
  const next = await round('v1.1.0')
  await reproduced(next, 'Duplicate')
  await expect(
    settleRound(
      {
        ...deps,
        openIssue: async (...args) => {
          await deps.openIssue(...args)
          await expect(
            settleRound(
              {
                ...deps,
                comment: async () => {
                  throw new Error('comment interrupted')
                },
              },
              next,
              { explored: false },
            ),
          ).rejects.toThrow('comment interrupted')
          throw new Error('response lost')
        },
      },
      old,
      { explored: false },
    ),
  ).rejects.toThrow('response lost')
  expect(await settleRound(deps, next, { explored: false })).toMatchObject({ duplicate: 1 })
  expect(await settleRound(deps, old, { explored: false })).toMatchObject({ filed: 1 })
  expect(opened).toHaveLength(1)
})

it.each([true, false])(
  'counts the fifth issue against its expired creator after marker loss (successor settles first: %s)',
  async (successorFirst) => {
    const old = await round('v1.0.0')
    const { deps, opened, comments } = github()
    for (let i = 1; i < MAX_ISSUES_PER_ROUND; i++)
      await reproduced(old, 'Earlier', 'medium', '/old-' + i, 'explorer')
    await settleRound(deps, old, { explored: false })
    await getDb().update(releaseCheckRound).set({ state: 'incomplete', endedAt: new Date() })
    const next = await round('v1.1.0')
    await reproduced(old, 'Fifth')
    await reproduced(next, 'Same symptom')

    // Stop after the issue claim commits, before settlement can mark the group filed.
    const db = getDb()
    const transact = db.transaction.bind(db)
    db.transaction = async (work, config) => {
      db.transaction = transact
      await transact(work, config)
      throw new Error('worker stopped')
    }
    await expect(settleRound({ ...deps, db }, old, { explored: false })).rejects.toThrow(
      'worker stopped',
    )
    expect(opened).toHaveLength(MAX_ISSUES_PER_ROUND)
    opened[4].body = 'Owner edit'
    await reproduced(old, 'Sixth', 'blocker', '/extra', 'explorer')
    for (let i = 0; i < MAX_ISSUES_PER_ROUND; i++)
      await reproduced(next, 'Next', 'low', '/new-' + i, 'explorer')
    const settleOld = () => settleRound(deps, old, { explored: false })
    const settleNext = () => settleRound(deps, next, { explored: true })
    const first = await (successorFirst ? settleNext() : settleOld())
    const second = await (successorFirst ? settleOld() : settleNext())
    expect(successorFirst ? second : first).toMatchObject({ filed: 5, held: 1, duplicate: 0 })
    expect(successorFirst ? first : second).toMatchObject({ filed: 5, held: 0, duplicate: 1 })
    expect(opened).toHaveLength(2 * MAX_ISSUES_PER_ROUND)
    expect(opened.some((issue) => issue.title.includes('Sixth'))).toBe(false)
    expect(comments).toHaveLength(1)
    expect((await states()).slice(4, 7)).toEqual([
      ['filed', 104],
      ['duplicate', 104],
      ['held', null],
    ])
  },
)

it('reserves a slot across retries when a legacy claim has two possible creators', async () => {
  const old = await round('v1.0.0')
  await reproduced(old, 'Earlier')
  await getDb().update(releaseCheckRound).set({ state: 'incomplete', endedAt: new Date() })
  const next = await round('v1.1.0')
  await reproduced(next, 'Later')
  const { deps, opened } = github()
  opened.push({ number: 100, title: 'Shared', body: 'No marker' })
  await getDb().insert(failureSignature).values({
    repository: REPO,
    signature: 'release-check:release:wrong_state_shown',
    issueNumber: 100,
  })
  await settleRound(deps, old, { explored: false })
  for (let i = 0; i < MAX_ISSUES_PER_ROUND; i++)
    await reproduced(old, 'More', 'medium', '/extra-' + i, 'explorer')
  expect(await settleRound(deps, old, { explored: false })).toMatchObject({
    duplicate: 1,
    held: 1,
    filed: MAX_ISSUES_PER_ROUND - 1,
  })
  expect(opened).toHaveLength(MAX_ISSUES_PER_ROUND)
})

describe('a post the trust layer refuses (#2019)', () => {
  const REASON = 'The text holds what looks like a phone number.'

  /** A fake GitHub whose guard refuses the issue of every finding titled `refused`. */
  function guarded(refused: string) {
    const fake = github()
    const open = fake.deps.openIssue
    fake.deps.openIssue = async (repo, issue) => {
      if (issue.title.includes(refused)) throw new GuardBlocked('pii_exposure', REASON)
      return open(repo, issue)
    }
    return fake
  }

  const refusals = async () =>
    (await getDb().select().from(releaseCheckFinding).orderBy(releaseCheckFinding.id)).map((f) => [
      f.title,
      f.state,
      f.issueNumber,
      f.refusedPolicy,
      f.refusedReason,
    ])

  it('files the other finding, holds the refused one with the policy and reason, and settles', async () => {
    const id = await round('v1.0.0')
    await passAll(id, ['release', 'send-work-back'])
    await reproduced(id, 'The tag is missing')
    await reproduced(id, 'Old version still shown', 'high', '/repositories', 'send-work-back')
    const { deps, opened } = guarded('Old version')

    const settled = await settleRound(deps, id, { explored: true })

    expect(settled).toEqual({ state: 'found', filed: 1, held: 1, duplicate: 0 })
    expect(opened.map((issue) => issue.title)).toEqual(['release: The tag is missing'])
    expect(await refusals()).toEqual([
      ['The tag is missing', 'filed', 100, null, null],
      ['Old version still shown', 'held', null, 'pii_exposure', REASON],
    ])
    expect((await roundRow(id)).state).toBe('found')
    expect(await getDb().select().from(failureSignature)).toHaveLength(1)
  })

  it('does not try the held finding again when the job comes back', async () => {
    const id = await round('v1.0.0')
    await passAll(id, ['send-work-back'])
    await reproduced(id, 'Old version still shown', 'high', '/repositories', 'send-work-back')
    await settleRound(guarded('Old version').deps, id, { explored: true })
    const { deps, writes } = github()

    expect(await settleRound(deps, id, { explored: true })).toEqual({
      state: 'found',
      filed: 0,
      held: 1,
      duplicate: 0,
    })
    expect(writes).toEqual([])
  })

  it('lets a later round file it once the guard allows it', async () => {
    const first = await round('v1.0.0')
    await passAll(first, ['send-work-back'])
    await reproduced(first, 'Old version still shown', 'high', '/repositories', 'send-work-back')
    await settleRound(guarded('Old version').deps, first, { explored: true })
    const later = await round('v1.0.1')
    await passAll(later, ['send-work-back'])
    await reproduced(later, 'Old version still shown', 'high', '/repositories', 'send-work-back')
    const { deps, opened } = github()

    expect(await settleRound(deps, later, { explored: true })).toMatchObject({ filed: 1 })
    expect(opened.map((issue) => issue.title)).toEqual(['send-work-back: Old version still shown'])
  })

  it('still fails on any other error, leaving the finding to be filed on a retry', async () => {
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'The tag is missing')
    const { deps } = github()
    deps.openIssue = async () => {
      throw new Error('GitHub answered 502')
    }

    await expect(settleRound(deps, id, { explored: true })).rejects.toThrow('502')
    expect(await states()).toEqual([['reproduced', null]])
  })
})
