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
  const stored = { ...repo, overlay: { egress: ['approved.org'] }, approvedRecipeEgress: [] }
  expect(currentOverlay(stored, {}, { recipe: { egress: ['approved.org'] } }).egress).toEqual([])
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
  const remaining = reverse(both, {}, first, [{ previous: first, next: both }])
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

it.each([
  { egress: ['approved.org'] },
  { egress: [] },
  { skills: ['reviewer', 'planner', 'builder'] },
  { fixes: [] },
  { instructions: {} },
  { checks: [{ name: 'test', command: 'npm test' }] },
])('refuses ineffective additions %j', (change) => {
  expect(adjusted(repo, change, { recipe: { egress: ['approved.org'] } })).toMatch(/nothing/)
})
it('does not store redundant recipe grants alongside a real change', () => {
  expect(
    adjusted(
      repo,
      { egress: ['approved.org'], costLimitUsd: 3 },
      { recipe: { egress: ['approved.org'] } },
    ),
  ).toEqual({ costLimitUsd: 3 })
})
it.each([
  { checks: [{ name: 'lint', command: 'npm run lint' }] },
  { instructions: { builder: 'same' } },
])('protects repeated additions even when their values match %j', (next) => {
  expect(reverse(next, {}, next, [{ previous: {}, next }])).toMatch(/conflict/)
})

it('refuses a run limit already supplied by the owner', () => {
  expect(adjusted({ ...repo, runLimitMinutes: 80 }, { runLimitMinutes: 80 })).toMatch(/nothing/)
})
