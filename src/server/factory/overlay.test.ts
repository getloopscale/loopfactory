import { expect, it } from 'vitest'
import {
  changeSchema,
  supplement,
  additionalChecks,
  protectedChange,
  limits,
  checkBudget,
} from './overlay'
import { catalog, emptyConfig, enableSkills, roleSelection } from './skill-catalog'

it.each(['addFix', 'removeFix', 'replaceFix'])(
  'rejects %s even alongside a valid change',
  (kind) => {
    for (const input of [
      { kind, command: 'edit' },
      { kind: 'instruction', role: 'builder', text: 'Hi', [kind]: 'edit' },
    ])
      expect(() => changeSchema.parse(input)).toThrow(kind)
  },
)
it.each(['removeCheck', 'replaceCheck', 'disableReview', 'loosenGate', 'egress'])(
  'refuses %s',
  (kind) => {
    expect(protectedChange(changeSchema.parse({ kind, target: 'test' }))).toBeTruthy()
  },
)
it('preserves existing checks and owner instructions and appends by role', () => {
  const base = [{ name: 'test', command: 'npm test' }]
  expect(
    additionalChecks(base, [
      { kind: 'addCheck', name: 'test', command: 'false' },
      { kind: 'addCheck', name: 'lint', command: 'lint' },
    ]),
  ).toEqual([...base, { name: 'lint', command: 'lint' }])
  expect(
    supplement({ builder: 'owner', planner: 'plan' }, [
      { kind: 'instruction', role: 'builder', text: 'extra' },
    ]),
  ).toEqual({ builder: 'owner\n\nextra', planner: 'plan' })
  expect(limits([])).toEqual({})
  expect(
    limits(
      [
        { kind: 'runLimitMinutes', value: 60 },
        { kind: 'costLimitUsd', value: 2 },
      ],
      90,
    ),
  ).toEqual({ runLimitMs: 3600000, costLimitUsd: 2 })
  expect(() => checkBudget(2, 2)).toThrow(/cost limit/)
})
it('adds one skill role in one repository without replacing inherited assignments', () => {
  const config = enableSkills(emptyConfig(), 'a/b', [
    { kind: 'enableSkill', id: 'factory/planner', role: 'builder' },
  ])
  const selected = (repo: string) =>
    roleSelection(config, repo, 'builder', catalog(config)).chosen.map((s) => s.id)
  expect(selected('a/b')).toEqual(['factory/builder', 'factory/planner'])
  expect(selected('a/c')).toEqual(['factory/builder'])
})
