import { expect, it } from 'vitest'
import { skillRoles } from '../../shared/skills'
import { catalog, emptyConfig, origins, selectSkills } from './skill-catalog'
import { bundles } from './skill-source'

const files = { 'x/SKILL.md': '---\nname: x\ndescription: a skill\n---\nRead me' }
const [skill] = bundles(files, 'team', 'abc')
const config = () => {
  const c = emptyConfig()
  c.sources.push({
    repository: 'a/b',
    ref: 'main',
    path: '',
    commit: 'abc',
    allowHooks: false,
    skills: [skill],
  })
  return c
}
it('combines three origins and preserves provenance without copying bodies into history', () => {
  const checkout = bundles(files, 'checkout:o/r', '123', false, true)
  const c = config()
  expect(catalog(c, checkout)).toHaveLength(5)
  expect(origins(selectSkills(c, 'o/r', 'builder', checkout))).toEqual([
    { source: 'factory', commit: expect.toBeOneOf([null, expect.any(String)]), name: 'builder' },
    { source: 'checkout:o/r', commit: '123', name: 'x' },
  ])
})
it.each(skillRoles)('applies repository overrides before global %s settings', (role) => {
  const c = config()
  c.assignments['*'] = { [skill.id]: [role] }
  c.assignments['o/r'] = { [skill.id]: [] }
  expect(selectSkills(c, 'else/where', role)).toContain(skill)
  expect(selectSkills(c, 'O/R', role)).not.toContain(skill)
  expect(selectSkills(c, 'o/r', role, [], false).every((s) => s.builtin)).toBe(true)
})
it('rejects conflicting names and excludes both sources on public untrusted tasks', () => {
  const c = config()
  c.assignments['*'] = { [skill.id]: ['builder'], 'factory/builder': [] }
  const checkout = bundles(files, 'checkout:o/r', '123', false, true)
  expect(() => selectSkills(c, 'o/r', 'builder', checkout)).toThrow(/Duplicate/)
  expect(selectSkills(c, 'o/r', 'builder', checkout, false)).toEqual([])
  expect(selectSkills(c, 'o/r', 'builder')).toEqual([skill])
  c.assignments['o/r'] = { 'factory/planner': ['builder'] }
  expect(selectSkills(c, 'o/r', 'builder', checkout, false).map((s) => s.name)).toEqual(['planner'])
})

it('keeps refused checkout skills visible but never selects them, even when explicitly enabled', () => {
  const valid = files['x/SKILL.md']
  const checkout = bundles(
    {
      '.claude/skills/x/SKILL.md': valid,
      '.claude/skills/broken/SKILL.md': 'broken',
      '.agents/skills/dynamic/SKILL.md': valid + ' !`echo test`',
      '.agents/skills/hooked/SKILL.md': valid.replace('name: x', 'name: hooked\nhooks: {}'),
      '.agents/skills/unsafe/SKILL.md': valid,
      '.agents/skills/unsafe/hooks/hooks.json': '{}',
      '.agents/skills/inferred/SKILL.md': valid.replace('name: x\n', ''),
    },
    'checkout:o/r',
    'abc',
    false,
    true,
  )
  const c = emptyConfig()
  expect(checkout.filter((s) => s.refused)).toHaveLength(5)
  for (const s of checkout.filter((s) => s.refused)) {
    expect(s.files).toEqual({})
    c.assignments['o/r'] = { ...c.assignments['o/r'], [s.id]: ['builder'] }
  }
  expect(selectSkills(c, 'o/r', 'builder', checkout).map((s) => s.name)).toEqual(['builder', 'x'])
})

it('excludes old pins with only a directory-inferred name from history and installation', () => {
  const c = config()
  c.sources[0].skills = [
    { ...skill, files: { 'SKILL.md': '---\ndescription: inferred\n---\nbody' } },
  ]
  c.assignments['*'] = { [skill.id]: ['builder'] }
  expect(origins(selectSkills(c, 'o/r', 'builder')).map((s) => s.name)).toEqual(['builder'])
})

it('rechecks multiline commands in saved pins against the source permission', () => {
  const c = config()
  const body = files['x/SKILL.md'] + '\n```!\necho run\n```'
  c.sources[0].skills = [{ ...skill, files: { 'SKILL.md': body } }]
  c.assignments['*'] = { [skill.id]: ['builder'] }
  const names = () => selectSkills(c, 'o/r', 'builder').map((s) => s.name)
  expect(names()).toEqual(['builder'])
  c.sources[0].allowHooks = true
  expect(names()).toEqual(['builder', 'x'])
})

it('refuses automatic commands in checkout snapshots saved before validation changed', () => {
  const body = files['x/SKILL.md'] + '\n```!\necho run\n```'
  const checkout = [{ ...skill, checkout: true, files: { 'SKILL.md': body } }]
  const c = { ...emptyConfig(), evaluationCheckout: checkout }
  expect(selectSkills(c, 'o/r', 'builder', checkout).map((s) => s.name)).toEqual(['builder'])
})
