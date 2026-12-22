import { describe, expect, it } from 'vitest'

import { effectiveOf, engineOptions, ROLE_ENV } from './settings'

// The token the panel saved lives in the project folder; a test that reads it depends on the machine.
const nothingSaved = { FACTORY_CLAUDE_TOKEN_FILE: '/nonexistent/claude-oauth-token' }
const withClaude = { ...nothingSaved, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' }
const withBoth = { ...withClaude, CODEX_HOME: '/nowhere' }

// The default planner depends on whether codex can start, which depends on the machine.
const cannotStart = () => false

describe('which agent a role uses', () => {
  it('reads each role from the variable it always came from', () => {
    expect(ROLE_ENV).toEqual({
      builder: 'FACTORY_HARNESS',
      planner: 'FACTORY_PLANNER',
      reviewer: 'FACTORY_REVIEWER',
      merger: 'FACTORY_MERGER',
      security: 'FACTORY_SECURITY',
      lens: 'FACTORY_LENS',
    })
  })

  it('plans and reviews with codex by default when codex can start, and builds with claude-code', () => {
    expect(effectiveOf({}, () => true)).toEqual({
      builder: 'claude-code',
      planner: 'codex',
      reviewer: 'codex',
      merger: 'claude-code',
      security: 'claude-code',
      lens: 'codex',
    })
  })

  it('is claude-code for all three when nothing says otherwise and codex cannot start', () => {
    expect(effectiveOf({}, cannotStart)).toEqual({
      builder: 'claude-code',
      planner: 'claude-code',
      reviewer: 'claude-code',
      merger: 'claude-code',
      security: 'claude-code',
      lens: 'claude-code',
    })
  })

  it('makes the planner and the reviewer follow the builder, until each is given another', () => {
    expect(effectiveOf({ FACTORY_HARNESS: 'codex' }, cannotStart)).toEqual({
      builder: 'codex',
      planner: 'codex',
      reviewer: 'codex',
      merger: 'codex',
      security: 'codex',
      lens: 'codex',
    })
    expect(
      effectiveOf({ FACTORY_HARNESS: 'codex', FACTORY_REVIEWER: 'claude-code' }, cannotStart),
    ).toEqual({
      builder: 'codex',
      planner: 'codex',
      reviewer: 'claude-code',
      merger: 'codex',
      security: 'codex',
      lens: 'claude-code',
    })
    expect(effectiveOf({ FACTORY_PLANNER: 'codex' }, cannotStart).planner).toBe('codex')
    expect(effectiveOf({ FACTORY_MERGER: 'codex' }, cannotStart).merger).toBe('codex')
    expect(effectiveOf({ FACTORY_PLANNER: '', FACTORY_HARNESS: '' }, cannotStart)).toEqual({
      builder: 'claude-code',
      planner: 'claude-code',
      reviewer: 'claude-code',
      merger: 'claude-code',
      security: 'claude-code',
      lens: 'claude-code',
    })
  })
})

describe('the lens', () => {
  it('follows the reviewer, not the builder, until it is given an agent of its own (#701)', () => {
    expect(effectiveOf({ FACTORY_REVIEWER: 'codex' }, cannotStart).lens).toBe('codex')
    expect(
      effectiveOf({ FACTORY_HARNESS: 'codex', FACTORY_REVIEWER: 'claude-code' }, cannotStart).lens,
    ).toBe('claude-code')
    expect(
      effectiveOf({ FACTORY_REVIEWER: 'claude-code', FACTORY_LENS: 'codex' }, cannotStart),
    ).toMatchObject({ reviewer: 'claude-code', lens: 'codex' })
  })
})

describe('the agents that could start now', () => {
  it('lists every agent the factory knows, ready or not', () => {
    expect(engineOptions(nothingSaved).map((o) => o.id)).toEqual([
      'claude-code',
      'codex',
      'loopcode',
    ])
  })

  it('says what is missing for one that cannot start, instead of hiding it', () => {
    const [claude] = engineOptions(nothingSaved)
    expect(claude.ready).toBe(false)
    expect(claude.problem).toBeTruthy()
    expect(JSON.stringify(engineOptions(nothingSaved))).not.toContain('sk-ant')
  })

  it('calls an agent ready when its credential is there', () => {
    expect(engineOptions(withClaude).find((o) => o.id === 'claude-code')).toEqual({
      id: 'claude-code',
      ready: true,
    })
    expect(withBoth).toBeDefined()
  })
})
