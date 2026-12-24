import { expect, it } from 'vitest'
import { roles } from '../../shared/repository-configuration'
import { withInstructions } from './role-instructions'

it.each(roles)('retains the factory prompt and appends only the %s addition', (role) => {
  const base = 'Mandatory rules and output format'
  expect(withInstructions({}, role, base)).toBe(base)
  const value = withInstructions(Object.fromEntries(roles.map((r) => [r, 'only ' + r])), role, base)
  expect(value.startsWith(base)).toBe(true)
  expect(value.endsWith('only ' + role)).toBe(true)
  for (const other of roles) if (other !== role) expect(value).not.toContain('only ' + other)
})
