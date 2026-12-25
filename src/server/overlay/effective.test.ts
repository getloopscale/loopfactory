import { it, expect } from 'vitest'
import { checksFor, instructionsFor, limits } from './effective'
import { emptyConfig, selectSkills, withSkillEnables } from '../factory/skill-catalog'
it('appends checks after fallback selection without shadowing existing gates', () => {
  const original = [
    { name: 'test', command: 'npm test' },
    { name: 'changeset', command: 'mandatory' },
  ]
  expect(
    checksFor(original, [
      { kind: 'addCheck', name: 'test', command: 'other' },
      { kind: 'addCheck', name: 'lint', command: 'lint' },
    ]),
  ).toEqual([...original, { name: 'lint', command: 'lint' }])
  expect(original).toHaveLength(2)
})
it('preserves manual settings and other roles', () => {
  expect(
    instructionsFor({ builder: 'owner', reviewer: 'review' }, [
      { kind: 'instruction', role: 'builder', text: 'more' },
    ]),
  ).toEqual({ builder: 'owner\n\nmore', reviewer: 'review' })
  expect(
    limits({ runLimitMinutes: 55, costLimitUsd: 1 }, [
      { kind: 'runLimit', minutes: 75 },
      { kind: 'costLimit', usd: 0.5 },
    ]),
  ).toEqual({ minutes: 55, usd: 0.5 })
})
it('keeps skill changes local to a repository and role', () => {
  const base = emptyConfig()
  const config = withSkillEnables(base, 'one', [
    { kind: 'enableSkill', id: 'factory/builder', role: 'planner' },
  ])
  expect(selectSkills(config, 'one', 'planner').map((s) => s.id)).toContain('factory/builder')
  expect(selectSkills(config, 'two', 'planner').map((s) => s.id)).not.toContain('factory/builder')
  expect(base.assignments).toEqual({})
})
