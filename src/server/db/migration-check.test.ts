import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { type Journal, journalProblems, pendingMigrations, startupCheck } from './migration-check'

describe('journalProblems', () => {
  const now = 1798640000000
  const applied = [
    { tag: '0111_machine_key', when: 1798600907812 },
    { tag: '0112_calibration_drawn', when: 1798700000000 },
    { tag: '0113_calibration_pass_probability', when: 1798800000000 },
  ]

  it('finds nothing wrong with entries in order and dated before now', () => {
    expect(
      journalProblems(
        {
          entries: [
            { tag: '0001_a', when: 100 },
            { tag: '0002_b', when: 200 },
          ],
        },
        300,
      ),
    ).toEqual([])
  })

  it('names an entry dated at or before the one before it', () => {
    const problems = journalProblems(
      {
        entries: [
          { tag: '0001_a', when: 200 },
          { tag: '0002_b', when: 100 },
          { tag: '0003_c', when: 100 },
        ],
      },
      300,
    )
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('0002_b')
    expect(problems[1]).toContain('0003_c')
  })

  it('names an entry dated after now', () => {
    const problems = journalProblems(
      {
        entries: [
          { tag: '0001_a', when: 100 },
          { tag: '0002_b', when: 400 },
        ],
      },
      300,
    )
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('0002_b')
    expect(problems[0]).toContain('drizzle-kit generate')
  })

  it('accepts only 0112_calibration_drawn and 0113_calibration_pass_probability dated after now', () => {
    expect(journalProblems({ entries: applied }, now)).toEqual([])
    const renamed = applied.map((e, i) => (i === 2 ? { ...e, tag: '0113_other' } : e))
    const problems = journalProblems({ entries: renamed }, now)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('0113_other')
  })

  it('reports a migration generated now that sorts under 0113', () => {
    const problems = journalProblems(
      { entries: [...applied, { tag: '0114_new', when: 1798635532704 }] },
      now,
    )
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('0114_new')
    expect(problems[0]).toContain('0113_calibration_pass_probability')
  })

  it('the committed journal is in order and dated no later than now', () => {
    const path = fileURLToPath(new URL('../../../drizzle/meta/_journal.json', import.meta.url))
    const journal = JSON.parse(readFileSync(path, 'utf8')) as Journal
    expect(journal.entries.length).toBeGreaterThan(0)
    expect(journalProblems(journal, Date.now())).toEqual([])
    const byTag = new Map(journal.entries.map((e) => [e.tag, e.when]))
    expect(byTag.get('0112_calibration_drawn')).toBe(1798700000000)
    expect(byTag.get('0113_calibration_pass_probability')).toBe(1798800000000)
    expect(byTag.get('0114_agent_run_own_cost')).toBe(1798900000000)
  })
})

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
