import { describe, expect, it, vi } from 'vitest'

import { FACTORY_LABEL_SPEC, patchProblem, planIssuesKey, startIssue, withPlanLock } from './work'

/** A pool whose advisory locks behave like Postgres's: a second lock on a held key waits for the unlock. */
const locks = vi.hoisted(() => {
  const held = new Map<string, Array<() => void>>()
  const log: string[] = []
  let released = 0
  const client = {
    async query(text: string, [key]: [string]) {
      if (text.includes('pg_advisory_lock')) {
        if (held.has(key)) await new Promise<void>((resolve) => held.get(key)!.push(resolve))
        else held.set(key, [])
        log.push(`lock ${key}`)
      } else {
        log.push(`unlock ${key}`)
        const next = held.get(key)!.shift()
        if (next) next()
        else held.delete(key)
      }
    },
    release: () => void released++,
  }
  return { held, log, client, released: () => released }
})
vi.mock('../db', () => ({ getPool: () => ({ connect: async () => locks.client }) }))

describe('startIssue', () => {
  function setup(rows = [{ fullName: 'Owner/Repo', enabled: true }]) {
    type Deps = Parameters<typeof startIssue>[0]
    const db = {
      select: () => ({ from: () => ({ where: async () => rows }) }),
    } as unknown as Deps['db']
    const github = {
      installationToken: vi.fn(async () => ({ token: 'scoped', expiresAt: new Date() })),
    }
    const issues = {
      ensureLabel: vi.fn<Deps['issues']['ensureLabel']>(),
      addLabels: vi.fn<Deps['issues']['addLabels']>(),
    }
    return { db, github, issues }
  }

  it('adds only factory to the original issue using the enabled repository name', async () => {
    const deps = setup()
    await startIssue(deps, 'owner/repo', 14)
    expect(deps.github.installationToken).toHaveBeenCalledWith('Owner/Repo')
    expect(deps.issues.ensureLabel).toHaveBeenCalledWith('Owner/Repo', 'scoped', FACTORY_LABEL_SPEC)
    expect(deps.issues.addLabels).toHaveBeenCalledExactlyOnceWith('Owner/Repo', 'scoped', 14, [
      'factory',
    ])
  })

  it('refuses disabled and unknown repositories before contacting GitHub', async () => {
    for (const rows of [[], [{ fullName: 'Owner/Repo', enabled: false }]]) {
      const deps = setup(rows)
      await expect(startIssue(deps, 'owner/repo', 14)).rejects.toThrow('not enabled')
      expect(deps.github.installationToken).not.toHaveBeenCalled()
      expect(deps.issues.addLabels).not.toHaveBeenCalled()
    }
  })

  it('propagates a label failure without confirming success', async () => {
    const deps = setup()
    deps.issues.addLabels.mockRejectedValue(new Error('issue not found'))
    await expect(startIssue(deps, 'owner/repo', 14)).rejects.toThrow('issue not found')
  })
})

const agents = ['claude-code', 'codex']
const problem = (patch: Parameters<typeof patchProblem>[0]) => patchProblem(patch, agents)

describe('patchProblem', () => {
  it('accepts risk patterns that read as high: or medium: and a glob, and refuses any other line', () => {
    expect(problem({ riskPatterns: ['high: src/auth/**', 'medium: **/api/**'] })).toBeUndefined()
    expect(problem({ riskPatterns: [] })).toBeUndefined()
    expect(problem({ riskPatterns: ['src/auth/**'] })).toContain('is not a pattern')
  })

  it('has nothing to say about an empty patch or a good one', () => {
    expect(problem({})).toBeUndefined()
    expect(
      problem({
        enabled: true,
        checks: [{ name: 'unit', command: 'pnpm test' }],
        egress: ['pypi.org'],
        harness: 'codex',
        reviewer: 'claude-code',
        releaseMode: 'auto',
      }),
    ).toBeUndefined()
    expect(problem({ checks: null, harness: null, reviewer: null })).toBeUndefined()
  })

  it('allows exactly eight checks and twenty domains', () => {
    const checks = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `c${i}`, command: 'x' }))
    const domains = (n: number) => Array.from({ length: n }, (_, i) => `d${i}.com`)
    expect(problem({ checks: checks(8) })).toBeUndefined()
    expect(problem({ checks: checks(9) })).toBe('at most 8 checks')
    expect(problem({ egress: domains(20) })).toBeUndefined()
    expect(problem({ egress: domains(21) })).toBe('at most 20 domains')
  })

  it('takes check names of letters, digits, - and _, up to 31 characters, starting with a letter or digit', () => {
    const named = (name: string) => problem({ checks: [{ name, command: 'x' }] })
    for (const ok of ['a', '9lives', 'unit-test_2', 'a'.repeat(31)])
      expect(named(ok), ok).toBeUndefined()
    for (const bad of ['', 'Unit', '-a', '_a', 'a b', 'a'.repeat(32)]) {
      expect(named(bad), bad).toMatch(/is not a check name/)
    }
  })

  it('wants one line of at most 500 characters for each command, and distinct names', () => {
    const command = (c: string) => problem({ checks: [{ name: 'a', command: c }] })
    expect(command('x'.repeat(500))).toBeUndefined()
    expect(command('x'.repeat(501))).toMatch(/at most 500/)
    expect(command('   ')).toMatch(/one line/)
    expect(command('a\nb')).toMatch(/one line/)
    expect(
      problem({
        checks: [
          { name: 'a', command: 'x' },
          { name: 'a', command: 'y' },
        ],
      }),
    ).toBe('two checks are named "a"')
  })

  it('takes fixes with the limits of checks: eight at most, each one line of at most 500 characters', () => {
    const fixes = (n: number) => Array.from({ length: n }, () => 'pnpm prettier --write .')
    expect(problem({ fixes: [] })).toBeUndefined()
    expect(problem({ fixes: fixes(8) })).toBeUndefined()
    expect(problem({ fixes: fixes(9) })).toBe('at most 8 fixes')
    expect(problem({ fixes: [`  ${'x'.repeat(500)}  `] })).toBeUndefined()
    for (const bad of ['x'.repeat(501), '   ', 'a\nb']) {
      expect(problem({ fixes: ['ok', bad] }), bad).toBe(
        'each fix must be one line of at most 500 characters',
      )
    }
  })

  it('takes a run limit from 50 to 240 minutes, and null to go back to the default', () => {
    const refused = 'a run may last from 50 to 240 minutes'
    for (const ok of [null, 50, 240])
      expect(problem({ runLimitMinutes: ok }), `${ok}`).toBeUndefined()
    for (const bad of [49, 241]) expect(problem({ runLimitMinutes: bad }), `${bad}`).toBe(refused)
  })

  it('takes lead time limits with the at-risk one under the overdue one, and null for the defaults', () => {
    expect(problem({ leadTimeAtRiskMinutes: 120, leadTimeOverdueMinutes: 480 })).toBeUndefined()
    expect(problem({ leadTimeAtRiskMinutes: null, leadTimeOverdueMinutes: null })).toBeUndefined()
    expect(problem({ leadTimeAtRiskMinutes: 480, leadTimeOverdueMinutes: 120 })).toMatch(
      /must be under the overdue limit/,
    )
    expect(problem({ leadTimeAtRiskMinutes: 2 })).toMatch(/from 5 to 10080 minutes/)
  })

  it('accepts a domain in any case, and refuses what is not a hostname', () => {
    expect(problem({ egress: ['PyPI.ORG'] })).toBeUndefined()
    expect(problem({ egress: ['pypi.org', 'localhost'] })).toBe('"localhost" is not a domain name')
  })

  it('names the known agents when one is not known, for the builder and the reviewer alike', () => {
    expect(problem({ harness: 'gpt' })).toBe('unknown agent "gpt" (known: claude-code, codex)')
    expect(problem({ reviewer: 'gpt' })).toBe('unknown reviewer "gpt" (known: claude-code, codex)')
  })
})

describe('patchProblem and the release branch', () => {
  it('accepts a branch name, and null to go back to the default branch', () => {
    expect(problem({ releaseBranch: 'main' })).toBeUndefined()
    expect(problem({ releaseBranch: null })).toBeUndefined()
  })

  it('refuses a name git would not take', () => {
    expect(problem({ releaseBranch: '--force' })).toBe('"--force" is not a branch name')
  })
})

describe('patchProblem and the branch', () => {
  it('accepts a branch name, and null to go back to the default', () => {
    expect(problem({ baseBranch: 'develop' })).toBeUndefined()
    expect(problem({ baseBranch: 'release/1.2' })).toBeUndefined()
    expect(problem({ baseBranch: null })).toBeUndefined()
  })

  it('refuses a name git would not take, and says which', () => {
    expect(problem({ baseBranch: '--upload-pack=x' })).toBe(
      '"--upload-pack=x" is not a branch name',
    )
    expect(problem({ baseBranch: 'a b' })).toBe('"a b" is not a branch name')
  })
})

describe('withPlanLock', () => {
  it('lets one call for a plan in at a time: the second starts only after the first ends', async () => {
    let open!: () => void
    const order: string[] = []
    const first = withPlanLock(1, async () => {
      order.push('first starts')
      await new Promise<void>((resolve) => (open = resolve))
      order.push('first ends')
      return 'one'
    })
    const second = withPlanLock(1, async () => {
      order.push('second starts')
      return 'two'
    })
    await vi.waitFor(() => expect(order).toEqual(['first starts']))
    open()
    expect(await Promise.all([first, second])).toEqual(['one', 'two'])
    expect(order).toEqual(['first starts', 'first ends', 'second starts'])
    expect(locks.held.size).toBe(0)
  })

  it('releases the lock and the connection when the work throws, so the next call carries on', async () => {
    const before = locks.released()
    await expect(
      withPlanLock(2, async () => {
        throw new Error('GitHub answered 502')
      }),
    ).rejects.toThrow('502')
    expect(await withPlanLock(2, async () => 'again')).toBe('again')
    expect(locks.released() - before).toBe(2)
    expect(locks.held.size).toBe(0)
  })

  it('keys the lock by plan, so two plans do not wait for each other', async () => {
    expect(planIssuesKey(3)).not.toBe(planIssuesKey(4))
    let open!: () => void
    const slow = withPlanLock(3, () => new Promise<void>((resolve) => (open = resolve)))
    expect(await withPlanLock(4, async () => 'other plan')).toBe('other plan')
    open()
    await slow
  })
})
