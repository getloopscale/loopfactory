import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  failureSignature,
  releaseCheckFinding,
  releaseCheckJourney,
  releaseCheckRound,
} from '../db/schema'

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
import { MAX_ISSUES_PER_ROUND, type Severity } from './decide'
import type { Journey } from './journeys'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table release_check_finding, release_check_journey, release_check_round, failure_signature restart identity cascade',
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
  const comments: { number: number; body: string }[] = []
  const opened: { number: number; title: string; body: string; labels?: string[] }[] = []
  const deps: SettleDeps = {
    db: getDb(),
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
    hasComment: async (_repo, number, marker) =>
      comments.some((c) => c.number === number && c.body.endsWith(marker)),
    comment: async (_repo, number, body) => {
      comments.push({ number, body })
      writes.push(`comment #${number}: ${body}`)
    },
    reopenIssue: async (_repo, number) => {
      closed.delete(number)
      writes.push(`reopen #${number}`)
    },
  }
  return { deps, writes, closed, opened }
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
) {
  const id = await reportFinding(getDb(), roundId, finding(title, { severity }))
  await recordReproduction(getDb(), id, { reproduced: true, symptom: 'wrong_state_shown', surface })
  return id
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
    const findingId = await reportFinding(getDb(), id, finding('The tag is missing'))

    expect(await recordReproduction(getDb(), findingId, { reproduced: false })).toBe(true)
    expect(await recordReproduction(getDb(), findingId, { reproduced: true })).toBe(false)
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

  it('files a reproduced finding in auto, with the factory label and the release it was seen on', async () => {
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'The tag is missing')
    const { deps, opened, writes } = github()

    const settled = await settleRound(deps, id, { explored: true })

    expect(settled).toEqual({ state: 'found', filed: 1, held: 0, duplicate: 0 })
    expect(writes).toEqual(['labels release-check,bug,factory', 'open #100'])
    expect(opened[0].title).toBe('release: The tag is missing')
    expect(opened[0].labels).toEqual(['release-check', 'bug', 'factory'])
    expect(opened[0].body).toContain('v1.0.0 (`sha-v1.0.0`)')
    expect(opened[0].body).toContain('No secrets in the body.')
    expect(await states()).toEqual([['filed', 100]])
  })

  it('files one issue naming both journeys and their evidence for the same symptom and page', async () => {
    const id = await round('v1.0.0')
    await passAll(id, ['release', 'send-work-back'])
    await reproduced(id, 'The tag is missing')
    const second = await reportFinding(
      getDb(),
      id,
      finding('Old version still shown', { source: 'send-work-back', severity: 'high' }),
    )
    await recordReproduction(getDb(), second, {
      reproduced: true,
      symptom: 'wrong_state_shown',
      surface: '/repositories',
      evidence: [{ saw: 'Still on v0' }],
    })
    const { deps, opened, writes } = github()

    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      filed: 1,
      duplicate: 1,
      held: 0,
    })
    expect(opened).toHaveLength(1)
    expect(opened[0].title).toBe('send-work-back: Old version still shown')
    expect(opened[0].body).toContain('`send-work-back`, `release`')
    expect(opened[0].body).toContain('No tag appears.')
    expect(opened[0].body).toContain('Still on v0')
    expect(writes).toEqual(['labels release-check,bug,factory', 'open #100'])
    expect(await states()).toEqual([
      ['duplicate', 100],
      ['filed', 100],
    ])
  })

  it('files nothing for a finding nobody reproduced, and the round still ends', async () => {
    const id = await round('v1.0.0')
    await passAll(id)
    const findingId = await reportFinding(getDb(), id, finding('A flicker'))
    await recordReproduction(getDb(), findingId, { reproduced: false })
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
      await reproduced(id, `Broken ${n}`, 'high', `/page-${n}`)
    const { deps, opened } = github()

    const settled = await settleRound(deps, id, { explored: true })

    expect(settled).toMatchObject({ filed: MAX_ISSUES_PER_ROUND, held: 1 })
    expect(opened.map((issue) => issue.title)).not.toContain('release: A typo')
    expect((await states())[0]).toEqual(['held', null])
  })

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

  it('verifies a finding whose issue closed once its journey passes again', async () => {
    const { deps, closed, writes } = await filedOnce()
    closed.add(100)
    const second = await round('v1.1.0')
    await passAll(second)

    expect((await settleRound(deps, second, { explored: true })).state).toBe('passed')

    expect(await states()).toEqual([['verified', 100]])
    expect(writes).toEqual([expect.stringMatching(/^comment #100: .*v1\.1\.0.*no longer saw it/)])
  })

  it('leaves it filed while its issue is open', async () => {
    const { deps, writes } = await filedOnce()
    const second = await round('v1.1.0')
    await passAll(second)

    await settleRound(deps, second, { explored: true })

    expect(await states()).toEqual([['filed', 100]])
    expect(writes).toEqual([])
  })

  it('comments once per later round on the open issue with every journey and fresh evidence', async () => {
    const { deps, writes, opened } = await filedOnce()
    for (const tag of ['v1.1.0', 'v1.2.0']) {
      const id = await round(tag)
      await passAll(id, ['release', 'send-work-back'])
      await reproduced(id, 'Still no new tag')
      const second = await reportFinding(
        getDb(),
        id,
        finding('Version did not change', { source: 'send-work-back' }),
      )
      await recordReproduction(getDb(), second, {
        reproduced: true,
        symptom: 'wrong_state_shown',
        surface: '/repositories',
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
      expect(comment).toContain('`release`, `send-work-back`')
      expect(comment).not.toContain('reopened')
    }
    expect(opened).toHaveLength(1)
    expect(await states()).toEqual([['filed', 100], ...Array(4).fill(['duplicate', 100])])
  })

  it('does not repeat a successful comment when a later filing fails and exploration repeats', async () => {
    const { deps, writes, opened } = await filedOnce()
    const id = await round('v1.1.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Old tag')
    await reproduced(id, 'Another page', 'low', '/health')
    const refusing = {
      ...deps,
      openIssue: async () => {
        throw new Error('GitHub answered 503')
      },
    }
    await expect(settleRound(refusing, id, { explored: true })).rejects.toThrow('503')
    expect(writes.filter((w) => w.startsWith('comment'))).toHaveLength(1)
    const fresh = await reportFinding(
      getDb(),
      id,
      finding('Explorer sees old version', { source: 'explorer' }),
    )
    await recordReproduction(getDb(), fresh, {
      reproduced: true,
      symptom: 'wrong_state_shown',
      surface: '/repositories',
    })
    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      duplicate: 2,
      filed: 1,
    })
    expect(writes.filter((w) => w.startsWith('comment'))).toHaveLength(1)
    expect(opened).toHaveLength(2)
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

  it('recovers an issue filed this round before the finding update committed without commenting', async () => {
    const { deps, writes } = github()
    const id = await round('v1.0.0')
    await passAll(id, ['release'])
    await reproduced(id, 'Missing')
    await getDb().insert(failureSignature).values({
      repository: REPO,
      signature: 'release-check:wrong_state_shown:/repositories',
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
    await reproduced(id, 'Same problem')
    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      filed: 1,
      duplicate: 1,
    })
    expect(opened).toHaveLength(1)
    expect(writes).toEqual(['labels release-check,bug,factory', 'open #100'])
  })

  it('reopens once each round even when closed again before a clean round', async () => {
    const { deps, closed, writes, opened } = await filedOnce()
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

  it('reopens the closed issue of a finding it reproduced again, and opens no second issue', async () => {
    const { deps, closed, writes, opened } = await filedOnce()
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
