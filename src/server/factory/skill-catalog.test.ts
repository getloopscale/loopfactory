import { expect, it } from 'vitest'
import { SKILL_ROLES } from '../../shared/panel'
import { factorySkills, selectedSkills, receipts, type Catalog } from './skill-catalog'
import type { SkillBundle } from './skill-source'

const x: SkillBundle = {
  name: 'x',
  id: 'registered:x',
  source: 'org/source',
  commit: 'sha',
  origin: 'registered',
  roles: [...SKILL_ROLES],
  files: { 'SKILL.md': 'x' },
}
const source = {
  repository: 'org/source',
  path: 'skills',
  ref: 'main',
  allowHooks: false,
  commit: 'sha',
  bundles: [x],
}
it.each(SKILL_ROLES)('resolves global and local choices for %s', (role) => {
  const global = { id: x.id, repository: null, role, enabled: true }
  const catalog: Catalog = { sources: [source], choices: [] }
  const read = (repo: string) => selectedSkills(catalog, [], repo, role, true)
  expect(read('other')).not.toContain(x)
  catalog.choices.push(global, { ...global, repository: 'o/r', enabled: false })
  expect(read('o/r')).not.toContain(x)
  expect(read('other')).toContain(x)
  catalog.choices.pop()
  expect(read('o/r')).toContain(x)
  expect(receipts([x])).toEqual([{ name: 'x', source: x.source, commit: 'sha' }])
})
it('restricts untrusted issues before resolving conflicts and keeps the role guard independent', () => {
  const catalog: Catalog = {
    sources: [source],
    choices: [{ id: x.id, repository: null, role: 'builder', enabled: true }],
  }
  const checkout = { ...x, id: 'checkout:x', origin: 'checkout' as const }
  expect(selectedSkills(catalog, [checkout], 'o/r', 'builder', false)).toEqual(
    factorySkills().slice(0, 1),
  )
  expect(() => selectedSkills(catalog, [checkout], 'o/r', 'builder', true)).toThrow(/Multiple/)
  expect(selectedSkills(catalog, [], 'o/r', 'security', true)).toEqual([])
})
