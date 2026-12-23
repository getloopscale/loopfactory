import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  selfDeployAttempt,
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
import { selfDeployPass, type PassDeps } from '../self-deploy/apply'
import { MAX_ISSUES_PER_ROUND, type Severity } from './decide'
import type { Journey } from './journeys'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query("delete from setting where key='self-deploy:discovery:o/factory'")
  await getPool().query(
    'truncate table self_deploy_attempt,release_check_finding, release_check_journey, release_check_round, failure_signature restart identity cascade',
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
    comment: async (_repo, number, body) => {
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
async function reproduced(roundId: number, title: string, severity: Severity = 'medium') {
  const id = await reportFinding(getDb(), roundId, finding(title, { severity }))
  await recordReproduction(getDb(), id, { reproduced: true })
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

  it('deploys while the long round runs and files its later finding without redeploying', async () => {
    const tag = 'v1.0.0'
    const id = await round(tag)
    const { sha } = await roundRow(id)
    const launches: string[] = []
    const source = {
      releases: async () => [{ tag, publishedAt: new Date() }],
      commitOf: async () => sha,
      contains: async () => true,
    }
    const deploy: PassDeps = {
      gate: async () => ({ ok: true, reason: 'passed' }),
      launch: async ({ commit }) => {
        launches.push(commit)
      },
      unitActive: async () => false,
      read: () => ({
        kind: 'result',
        result: {
          outcome: 'deployed',
          commitAfter: sha,
          reason: 'healthy',
          backup: null,
          migrated: false,
        },
      }),
    }
    const pass = (served: string) =>
      selfDeployPass(getDb(), source, REPO, { mode: 'auto', served, stateDir: '/state' }, deploy)
    expect(await pass('base')).toMatchObject({ action: 'deploy', commit: sha })
    await pass(sha)
    const attempts = () => getDb().select().from(selfDeployAttempt).orderBy(selfDeployAttempt.id)
    const before = await attempts()
    expect(before).toMatchObject([
      { outcome: 'gate_passed' },
      { outcome: 'deployed', commitAfter: sha },
    ])
    expect((await roundRow(id)).state).toBe('running')
    await passAll(id, ['release'])
    await reproduced(id, 'The tag is missing')
    const { deps, opened } = github()
    expect(await settleRound(deps, id, { explored: true })).toMatchObject({
      state: 'found',
      filed: 1,
    })
    expect(opened.map((issue) => issue.title)).toEqual(['release: The tag is missing'])
    await pass(sha)
    expect(await attempts()).toEqual(before)
    expect(launches).toEqual([sha])
  })

  it('files a reproduced finding in auto, with the factory label and the release it was seen on', async () => {
    const id = await round('v1.0.0')
    const before = await getDb()
      .insert(selfDeployAttempt)
      .values({
        tag: 'v1.0.0',
        commitTarget: 'sha-v1.0.0',
        commitAfter: 'sha-v1.0.0',
        outcome: 'deployed',
        mode: 'auto',
        reason: 'healthy',
      })
      .returning()
    await passAll(id, ['release'])
    await reproduced(id, 'The tag is missing')
    const { deps, opened, writes } = github()

    const settled = await settleRound(deps, id, { explored: true })

    expect(await getDb().select().from(selfDeployAttempt)).toEqual(before)
    expect(settled).toEqual({ state: 'found', filed: 1, held: 0, duplicate: 0 })
    expect(writes).toEqual(['labels release-check,bug,factory', 'open #100'])
    expect(opened[0].title).toBe('release: The tag is missing')
    expect(opened[0].labels).toEqual(['release-check', 'bug', 'factory'])
    expect(opened[0].body).toContain('v1.0.0 (`sha-v1.0.0`)')
    expect(opened[0].body).toContain('No secrets in the body.')
    expect(await states()).toEqual([['filed', 100]])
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
    for (let n = 0; n < MAX_ISSUES_PER_ROUND; n++) await reproduced(id, `Broken ${n}`, 'high')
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

  it.each(['after duplicate', 'during reopen'])(
    'remembers a reproduction when settlement stops %s',
    async (when) => {
      const { deps, closed, writes } = await filedOnce()
      closed.add(100)
      const second = await round('v1.1.0')
      await passAll(second)
      await reproduced(second, 'The tag is missing')
      const stop = async () => {
        throw new Error('worker stopped')
      }
      if (when === 'after duplicate') await reproduced(second, 'Another finding')
      const interrupted =
        when === 'after duplicate'
          ? { ...deps, ensureLabels: stop }
          : { ...deps, reopenIssue: stop }
      await expect(settleRound(interrupted, second, { explored: true })).rejects.toThrow(
        'worker stopped',
      )
      expect((await states())[1]).toEqual(['duplicate', 100])
      expect(closed.has(100)).toBe(true)
      expect((await settleRound(deps, second, { explored: true })).state).toBe('found')
      expect((await states())[0]).toEqual(['reopened', 100])
      expect(closed.has(100)).toBe(false)
      expect(writes.filter((w) => w.includes('#100'))).toEqual([
        'reopen #100',
        expect.stringMatching(/^comment #100: .*reproduced/),
      ])
    },
  )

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
