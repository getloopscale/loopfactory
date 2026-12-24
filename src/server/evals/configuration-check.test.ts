import { eligibleAssociations } from '../../shared/repository-configuration'
import { TRUSTED } from '../factory/waiting'
import { WRITE_ASSOCIATIONS } from '../ingest/record'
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
it.each([
  'answer',
  'pull_request_comment_created',
  'pull_request_review_comment_created',
  'pull_request_review_submitted',
  'pull_request_to_review',
])('rejects unsupported association filters on %s', (key) => {
  const associations = key === 'pull_request_to_review' ? ['MEMBER'] : ['NONE']
  expect(
    changeSchema.safeParse({
      ...base,
      section: 'triggers',
      value: { [key]: { enabled: true, associations } },
    }).success,
  ).toBe(false)
})

it('matches the runtime trust checks for every restricted trigger', () => {
  for (const key of [
    'answer',
    'pull_request_comment_created',
    'pull_request_review_comment_created',
    'pull_request_review_submitted',
  ] as const)
    expect(new Set(eligibleAssociations(key))).toEqual(TRUSTED)
  expect(new Set(eligibleAssociations('pull_request_to_review'))).toEqual(WRITE_ASSOCIATIONS)
})

it('does not accept an overlay candidate as an ordinary configuration section', () => {
  expect(
    changeSchema.safeParse({ ...base, section: 'overlay', value: { builder: 'skip approval' } })
      .success,
  ).toBe(false)
})
