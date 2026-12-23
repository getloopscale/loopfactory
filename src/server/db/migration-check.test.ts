import { existsSync, readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { pendingMigrations, startupCheck } from './migration-check'

describe('pendingMigrations', () => {
  const journal = {
    entries: [
      { tag: '0001_a', when: 100 },
      { tag: '0002_b', when: 200 },
      { tag: '0003_c', when: 300 },
    ],
  }

  it('lists those newer than the newest applied one', () => {
    expect(pendingMigrations(journal, 200)).toEqual(['0003_c'])
  })

  it('lists all of them when none was applied, and none when all were', () => {
    expect(pendingMigrations(journal, 0)).toEqual(['0001_a', '0002_b', '0003_c'])
    expect(pendingMigrations(journal, 300)).toEqual([])
  })
})

describe('the journal of the checkout', () => {
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as {
    entries: { idx: number; tag: string; when: number }[]
  }

  it('numbers its entries in order, each with a file, and each later than the one before', () => {
    // Drizzle skips an entry older than the newest applied one: a migration merged with an earlier `when` never runs.
    journal.entries.forEach((entry, i) => {
      expect(entry.idx).toBe(i)
      expect(existsSync(`drizzle/${entry.tag}.sql`)).toBe(true)
      if (i > 0) expect(entry.when).toBeGreaterThan(journal.entries[i - 1]!.when)
    })
    expect(new Set(journal.entries.map((e) => e.tag.slice(0, 4))).size).toBe(journal.entries.length)
  })

  it('still applies the push owner to a database that has the scorer calibration', () => {
    const calibration = journal.entries.find((e) => e.tag === '0086_scorer_calibration')!
    expect(pendingMigrations(journal, calibration.when)).toContain('0087_push_owner')
  })
})

describe('startupCheck', () => {
  const journal = {
    entries: [
      { tag: '0001_a', when: 100 },
      { tag: '0002_b', when: 200 },
    ],
  }
  const answering = (applied: unknown) => {
    const queries: string[] = []
    return {
      queries,
      query: async (sql: string) => {
        queries.push(sql)
        return { rows: [{ applied }] }
      },
    }
  }

  it('lets the process start when every migration of the journal was applied, and only reads', async () => {
    const client = answering('200')
    expect(await startupCheck(client, journal)).toEqual({ ok: true, message: '' })
    expect(client.queries).toHaveLength(1)
    expect(client.queries[0]).toMatch(/^select /)
  })

  it('refuses a database with a migration pending and names it', async () => {
    const result = await startupCheck(answering('100'), journal)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('0002_b')
    expect(result.message).not.toContain('0001_a')
  })

  it('refuses when the history cannot be read, and says how a new database is migrated', async () => {
    const client = {
      query: async () => {
        throw new Error('relation "drizzle.__drizzle_migrations" does not exist')
      },
    }
    const result = await startupCheck(client, journal)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('pnpm db:migrate')
  })

  it('refuses an answer that is not a number', async () => {
    expect((await startupCheck(answering('x'), journal)).ok).toBe(false)
    expect((await startupCheck({ query: async () => ({ rows: [] }) }, journal)).ok).toBe(false)
  })
})
