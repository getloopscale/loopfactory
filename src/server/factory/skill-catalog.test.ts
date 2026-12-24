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
  expect(selectSkills(c, 'o/r', 'builder', checkout, false).map((s) => s.name)).toEqual(['builder'])
  expect(selectSkills(c, 'o/r', 'builder')).toEqual([skill])
})
