import { expect, it } from 'vitest'
import { changeSchema } from '../panel/repository-configuration'
const base = { repository: 'a/b', expected: 0, section: 'instructions' }
it('refuses direct activation, unknown roles, malformed additions and unsupported filters', () => {
  for (const patch of [
    { value: { builder: 'ok' }, state: 'active' },
    { value: { other: 'bad' } },
    { value: { builder: 'x'.repeat(8001) } },
    { value: { builder: '\0' } },
    { section: 'triggers', value: { unknown: { enabled: false } } },
    {
      section: 'triggers',
      value: { check_run_completed: { enabled: true, associations: ['OWNER'] } },
    },
    { section: 'triggers', value: { answer: { enabled: true, label: 'x' } } },
  ]) {
    expect(changeSchema.safeParse({ ...base, ...patch }).success).toBe(false)
  }
  expect(changeSchema.safeParse({ ...base, value: { security: 'read carefully' } }).success).toBe(
    true,
  )
})
