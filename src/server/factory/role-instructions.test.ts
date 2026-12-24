import { expect, it } from 'vitest'
import { roles } from '../../shared/repository-configuration'
import { supplement, withInstructions } from './role-instructions'

it.each(roles)('retains the factory prompt and appends only the %s addition', (role) => {
  const base = 'Mandatory rules and output format'
  expect(withInstructions({}, role, base)).toBe(base)
  const value = withInstructions(Object.fromEntries(roles.map((r) => [r, 'only ' + r])), role, base)
  expect(value.startsWith(base)).toBe(true)
  expect(value.endsWith('only ' + role)).toBe(true)
  for (const other of roles) if (other !== role) expect(value).not.toContain('only ' + other)
})

it('keeps both levels of supplementary instructions after the factory prompt', () => {
  const owner = { builder: 'owner' }
  const prompt = withInstructions(supplement(owner, { builder: 'project' }), 'builder', 'factory')
  expect(prompt).toMatch(/^factory[\s\S]+owner\n\nproject$/)
  expect(owner.builder).toBe('owner')
})
