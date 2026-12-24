import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  PENDING_LIMIT_MS,
  readResult,
  settlePending,
  writeResult,
  type DeployResult,
} from './results'

const RESULT: DeployResult = {
  outcome: 'deployed',
  reason: 'production serves v0.31.0',
  commitAfter: 'b'.repeat(40),
  migrated: false,
  backup: '/backups/factory-20261222-100000.dump',
}

const failWith = (code: string) => () => {
  throw Object.assign(new Error(`${code}: reading`), { code })
}

describe('readResult (#1188)', () => {
  it('reads what writeResult wrote', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'self-deploy-')), 'attempt-1.result.json')
    writeResult(path, RESULT)
    expect(readResult(path)).toEqual({ kind: 'result', result: RESULT })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(RESULT)
  })

  it('preserves a transient Git read failure for the next pass', () => {
    const result = { ...RESULT, outcome: 'read_failed', reason: 'git fetch failed' }
    expect(readResult('result', () => JSON.stringify(result))).toEqual({ kind: 'result', result })
  })

  it('is missing only when the file is not there', () => {
    expect(readResult('/nowhere/attempt-1.result.json')).toEqual({ kind: 'missing' })
    expect(readResult('x', failWith('ENOENT'))).toEqual({ kind: 'missing' })
  })

  it('is an error for any other failure, or a file that holds no result', () => {
    expect(readResult('x', failWith('EACCES'))).toEqual({
      kind: 'error',
      error: 'EACCES: reading',
    })
    expect(readResult('x', failWith('EIO')).kind).toBe('error')
    expect(readResult('x', () => '{"outcome":').kind).toBe('error')
    expect(readResult('x', () => '{"outcome":"maybe"}').kind).toBe('error')
  })
})

describe('settlePending', () => {
  const started = new Date('2026-12-22T10:00:00Z')
  const soon = new Date(started.getTime() + 60_000)
  const late = new Date(started.getTime() + PENDING_LIMIT_MS + 1)

  it('settles an attempt with its result', () => {
    expect(settlePending({ kind: 'result', result: RESULT }, started, soon, null)).toEqual({
      action: 'settle',
      result: RESULT,
    })
  })

  it('keeps an attempt pending when its result is missing or could not be read', () => {
    expect(settlePending({ kind: 'missing' }, started, soon, false)).toEqual({ action: 'keep' })
    expect(settlePending({ kind: 'error', error: 'EIO' }, started, soon, null)).toEqual({
      action: 'keep',
      error: 'EIO',
    })
  })

  it('keeps an expired attempt whose result could not be read, and settles it once the read works', () => {
    expect(settlePending({ kind: 'error', error: 'EIO' }, started, late, false)).toEqual({
      action: 'keep',
      error: 'EIO',
    })
    expect(settlePending({ kind: 'error', error: 'EACCES' }, started, late, false).action).toBe(
      'keep',
    )
    // The next pass reads it.
    expect(settlePending({ kind: 'result', result: RESULT }, started, late, null)).toEqual({
      action: 'settle',
      result: RESULT,
    })
  })

  it('fails an expired attempt with no result only once its unit is known to be gone', () => {
    expect(settlePending({ kind: 'missing' }, started, late, true)).toEqual({ action: 'keep' })
    expect(settlePending({ kind: 'missing' }, started, late, null)).toEqual({ action: 'keep' })
    expect(settlePending({ kind: 'missing' }, started, late, false)).toMatchObject({
      action: 'settle',
      result: { outcome: 'failed', reason: 'the deploy wrote no result and its unit is gone' },
    })
  })
})
