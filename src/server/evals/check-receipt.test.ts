import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  completePass,
  findPass,
  fingerprint,
  receiptsFolder,
  recordPass,
  RECEIPT_VERSION,
  type Completed,
  type Pass,
} from './check-receipt'

const tree = () => {
  const root = mkdtempSync(join(tmpdir(), 'receipt-'))
  mkdirSync(join(root, 'src/server/agents/prompts'), { recursive: true })
  writeFileSync(join(root, 'src/server/agents/prompts/a.ts'), 'one')
  return root
}
const base = (root: string, over: Partial<Parameters<typeof fingerprint>[0]> = {}) =>
  fingerprint({ root, setup: { b: 'x' }, baseline: 'B', cases: 'C', ...over })

describe('fingerprint', () => {
  it('is the same for the same contents in another checkout', () => {
    expect(base(tree())).toBe(base(tree()))
  })
  it('changes with a file, an addition and a deletion', () => {
    const root = tree()
    const before = base(root)
    writeFileSync(join(root, 'src/server/agents/prompts/a.ts'), 'two')
    const edited = base(root)
    writeFileSync(join(root, 'src/server/agents/b.ts'), 'x')
    const added = base(root)
    expect(new Set([before, edited, added]).size).toBe(3)
  })
  it('changes when the case judge changes', () => {
    const root = tree()
    mkdirSync(join(root, 'src/server/evals'))
    const judge = join(root, 'src/server/evals/judge-case.ts')
    writeFileSync(judge, 'one')
    const before = base(root)
    writeFileSync(judge, 'two')
    expect(base(root)).not.toBe(before)
  })
  it('ignores tests under agents', () => {
    const root = tree()
    const before = base(root)
    writeFileSync(join(root, 'src/server/agents/a.test.ts'), 'x')
    expect(base(root)).toBe(before)
  })
  it('changes with the setup, the baseline and the cases', () => {
    const root = tree()
    const all = [
      base(root),
      base(root, { setup: { b: 'y' } }),
      base(root, { baseline: 'B2' }),
      base(root, { cases: 'C2' }),
    ]
    expect(new Set(all).size).toBe(4)
  })
})

describe('records', () => {
  const pass = (fp: string): Pass => ({
    version: RECEIPT_VERSION,
    fingerprint: fp,
    commit: 'abc',
    completedAt: 'now',
    quickCases: 5,
    judgeCases: 2,
    caseJudge: {
      advisory: true,
      results: [{ id: 'a', verdict: { status: 'unverified', reason: 'advisory only' } }],
    },
  })
  const folder = () => join(mkdtempSync(join(tmpdir(), 'passes-')), 'x', 'passes')

  it('stores the advisory judge without a passed verdict', () => {
    const f = folder()
    recordPass(f, pass('aa'))
    const receipt = JSON.parse(readFileSync(join(f, 'aa.json'), 'utf8'))
    expect(receipt.caseJudge).toEqual(pass('aa').caseJudge)
    expect(JSON.stringify(receipt.caseJudge)).not.toContain('passed')
  })

  it('finds a recorded pass and nothing for another fingerprint', () => {
    const f = folder()
    recordPass(f, pass('aa'))
    expect(findPass(f, 'aa')).toEqual(pass('aa'))
    expect(findPass(f, 'bb')).toBeUndefined()
    expect(readdirSync(f)).toEqual(['aa.json'])
  })
  it('never accepts a malformed, foreign or incomplete record', () => {
    const f = folder()
    mkdirSync(f, { recursive: true })
    writeFileSync(join(f, 'aa.json'), '{not json')
    expect(findPass(f, 'aa')).toBeUndefined()
    writeFileSync(join(f, 'cc.json'), JSON.stringify({ ...pass('dd') }))
    expect(findPass(f, 'cc')).toBeUndefined()
    writeFileSync(join(f, 'ee.json'), JSON.stringify({ ...pass('ee'), quickCases: 0 }))
    expect(findPass(f, 'ee')).toBeUndefined()
    writeFileSync(join(f, 'ff.json'), JSON.stringify({ ...pass('ff'), version: 0 }))
    expect(findPass(f, 'ff')).toBeUndefined()
  })
  it('keeps the records under the git common directory, shared by worktrees', () => {
    expect(receiptsFolder('/w/tree', '/m/.git')).toBe('/m/.git/loopfactory-evals/passes')
    expect(receiptsFolder('/m', '.git')).toBe('/m/.git/loopfactory-evals/passes')
  })
})

describe('completePass', () => {
  const ok: Completed = {
    ran: true,
    ok: true,
    reasons: [],
    quickCases: 5,
    skipped: 0,
    judgeCases: 2,
    judgePassed: 2,
  }
  it('accepts a whole, passed check', () => expect(completePass(ok)).toBe(true))
  it.each([
    ['not run', { ran: false }],
    ['failed', { ok: false }],
    ['with reasons', { reasons: ['worse'] }],
    ['with skipped cases', { skipped: 1 }],
    ['with no quick case', { quickCases: 0 }],
    ['with a judge case failed', { judgePassed: 1 }],
    ['with no judge case', { judgeCases: 0, judgePassed: 0 }],
  ] as [string, Partial<Completed>][])('refuses a check %s', (_n, over) =>
    expect(completePass({ ...ok, ...over })).toBe(false),
  )
})

it('binds the pass to the proposed instruction digest', () => {
  const root = tree()
  expect(base(root, { setup: { revision: 'first' } })).not.toBe(
    base(root, { setup: { revision: 'second' } }),
  )
})

it('invalidates a receipt when a checkout skill changes', () => {
  const root = tree()
  const before = base(root)
  mkdirSync(join(root, '.claude/skills/x'), { recursive: true })
  writeFileSync(join(root, '.claude/skills/x/SKILL.md'), 'new')
  expect(base(root)).not.toBe(before)
})

it('loads the same checked-in skill files the deploy receipt fingerprints', async () => {
  const { factoryCheckout } = await import('./check-receipt')
  const root = tree()
  const folder = join(root, '.agents/skills/migrate')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: migrate\ndescription: migrate\n---\nsteps')
  writeFileSync(join(folder, 'steps.md'), 'first')
  const before = base(root)
  const snapshot = factoryCheckout(root)
  expect(snapshot[0].files['steps.md']).toBe('first')
  writeFileSync(join(folder, 'steps.md'), 'second')
  expect(base(root)).not.toBe(before)
  expect(factoryCheckout(root)[0].files['steps.md']).toBe('second')
  expect(snapshot[0].files['steps.md']).toBe('first')
})

it('refuses linked skill files instead of fingerprinting external content', async () => {
  const { symlinkSync } = await import('node:fs')
  const root = tree()
  const folder = join(root, '.agents/skills/x')
  mkdirSync(folder, { recursive: true })
  symlinkSync(join(root, 'src/server/agents/prompts/a.ts'), join(folder, 'SKILL.md'))
  const { factoryCheckout } = await import('./check-receipt')
  const sibling = join(root, '.agents/skills/y')
  mkdirSync(sibling, { recursive: true })
  writeFileSync(join(sibling, 'SKILL.md'), '---\nname: y\ndescription: y\n---\nsteps')
  symlinkSync(sibling, join(root, '.codex'))
  const skills = factoryCheckout(root)
  expect(skills.find((s) => s.name === 'x')?.refused).toBe(true)
  expect(skills.find((s) => s.name === 'y')?.files['SKILL.md']).toContain('steps')
  const outside = join(root, 'outside')
  writeFileSync(outside, 'one')
  symlinkSync(outside, join(folder, 'notes'))
  const before = base(root)
  writeFileSync(outside, 'two')
  expect(base(root)).toBe(before)
})

it('requires a new measurement when only a checkout script executable bit changes', async () => {
  const { factoryCheckout } = await import('./check-receipt')
  const { measuredCheckout, emptyConfig } = await import('../factory/skill-catalog')
  const root = tree()
  const dir = join(root, '.agents/skills/x')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: x\ndescription: run checks\n---\nsteps')
  const script = join(dir, 'check')
  writeFileSync(script, 'echo ok', { mode: 0o644 })
  const before = base(root)
  const config = { ...emptyConfig(), evaluationCheckout: factoryCheckout(root) }
  chmodSync(script, 0o755)
  const checkout = factoryCheckout(root)
  expect(checkout[0].executables).toEqual(['check'])
  expect(base(root)).not.toBe(before)
  expect(measuredCheckout(config, checkout)).toEqual([])
})

it.each(['conversation', 'external-review', 'run'])('invalidates the receipt when %s skill decisions change', (module) => {
  const root = tree()
  mkdirSync(join(root, 'src/server/factory'))
  const file = join(root, 'src/server/factory', module + '.ts')
  writeFileSync(file, 'before')
  const before = base(root)
  writeFileSync(file, 'after')
  expect(base(root)).not.toBe(before)
})

it('keeps host trial evidence outside deploy passes', () => {
  const folder = tree()
  const summary = { cases: 0, passed: 0, passRate: 0, meanCostUsd: 0, meanDurationMs: 0 }
  recordPass(folder, {
    mode: 'trial',
    commit: 'abc',
    fingerprint: 'trial1',
    baselineCommit: 'base',
    completedAt: 'now',
    results: [],
    comparison: {
      ok: false,
      regressions: [],
      improvements: [],
      unmeasured: [],
      costNotes: [],
      reasons: ['unverified'],
      pValue: 1,
      now: summary,
      before: summary,
    },
  })
  expect(JSON.parse(readFileSync(join(folder, 'trial', 'trial1.json'), 'utf8'))).toMatchObject({
    mode: 'trial',
    commit: 'abc',
  })
  expect(findPass(folder, 'trial1')).toBeUndefined()
})
