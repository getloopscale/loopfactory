import { it, expect } from 'vitest'
import { adjusted, currentOverlay, reverse, type Project } from './overlay'
const repo = {
  overlay: {},
  checks: null,
  fixes: [],
  egress: [],
  approvedRecipeEgress: ['approved.org'],
} as unknown as Project
it('preserves inherited checks, active instructions and the other roles', () => {
  const next = adjusted(repo, {
    addChecks: [{ name: 'lint', command: 'npm run lint' }],
    instructions: { builder: 'more' },
  })
  if (typeof next === 'string') throw Error(next)
  expect(
    currentOverlay({ ...repo, overlay: next }, { builder: 'base', reviewer: 'review' }),
  ).toMatchObject({
    checks: [
      { name: 'test', command: 'npm test' },
      { name: 'lint', command: 'npm run lint' },
    ],
    instructions: { builder: 'base\n\nmore', reviewer: 'review' },
    skills: ['builder', 'planner', 'reviewer'],
  })
})
it.each([
  { checks: [] },
  { checks: [{ name: 'test', command: 'true' }] },
  { integrationChecks: [] },
  { reviewer: null },
  { riskPatterns: [] },
  { reviewExternalPulls: false },
  { egress: ['unknown.org'] },
  { addChecks: [{ name: 'changeset', command: 'true' }] },
  { instructions: { unknown: 'oops' } },
])('refuses unsafe changes %j', (change) => expect(typeof adjusted(repo, change)).toBe('string'))
it('filters formerly approved domains on read', () => {
  const next = adjusted(
    repo,
    { egress: ['approved.org'] },
    { recipe: { egress: ['approved.org'] } },
  )
  if (typeof next === 'string') throw Error(next)
  expect(currentOverlay({ ...repo, overlay: next, approvedRecipeEgress: [] }, {}).egress).toEqual(
    [],
  )
})
it('protects a subsequent edit during reversal', () => {
  expect(reverse({ costLimitUsd: 3 }, {}, { costLimitUsd: 2 })).toMatch(/conflicts/)
})

it('can undo independent checks and roles in either order', () => {
  const lint = { name: 'lint', command: 'npm run lint' }
  const build = { name: 'build', command: 'npm run build' }
  const first = { instructions: { builder: 'write tests' }, checks: [lint] }
  const both = {
    instructions: { builder: 'write tests', reviewer: 'check docs' },
    checks: [lint, build],
  }
  const remaining = reverse(both, {}, first)
  expect(remaining).toEqual({ instructions: { reviewer: 'check docs' }, checks: [build] })
  if (typeof remaining !== 'string') expect(reverse(remaining, first, both)).toEqual({})
})

it('requires both a live recipe request and approval for overlay domains', () => {
  const stored = { ...repo, overlay: { egress: ['approved.org'] } }
  const live = { recipe: { egress: ['approved.org', 'unapproved.org'] } }
  expect(currentOverlay(stored, {}).egress).toEqual([])
  expect(currentOverlay(stored, {}, live).egress).toEqual(['approved.org'])
  expect(adjusted(repo, { egress: ['approved.org'] }, { recipe: { egress: [] } })).toMatch(
    /recipe/i,
  )
  expect(adjusted(repo, { egress: ['unapproved.org'] }, live)).toMatch(/recipe/i)
})
