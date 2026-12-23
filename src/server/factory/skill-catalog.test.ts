import { expect, it } from 'vitest'
import { SKILL_ROLES } from '../../shared/panel'
import { factorySkills, readCatalog, selectedSkills, receipts, type Catalog } from './skill-catalog'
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
it('blocks shell substitutions in previously saved pins unless hooks were allowed', async () => {
  const files = { 'SKILL.md': 'Status: !`git status`' }
  const rows = [false, true].map((allowHooks) => ({
    key: 'skill:source:' + allowHooks,
    value: JSON.stringify({ ...source, allowHooks, bundles: [{ ...x, files }] }),
  }))
  const db = { select: () => ({ from: () => ({ where: () => ({ orderBy: () => rows }) }) }) }
  const { sources } = await readCatalog(db as unknown as Parameters<typeof readCatalog>[0])
  expect(sources[0].bundles[0].blocked).toBe(true)
  expect(sources[0].bundles[0].files).toEqual({})
  expect(sources[1].bundles[0]).toEqual({ ...x, files })
})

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

it('keeps a checkout hook visible but unavailable alongside safe and approved procedures', async () => {
  const { checkoutBundles } = await import('./skill-source')
  const manifest = (name: string) => '---\nname: ' + name + '\ndescription: Do work\n---\nWork'
  const checkout = await checkoutBundles(
    {
      '.agents/skills/good/SKILL.md': manifest('good'),
      '.agents/skills/good/x/SKILL.md': manifest('x'),
      '.agents/skills/good/x/hooks/start.sh': 'echo start',
      '.agents/skills/other/SKILL.md': manifest('other').replace(
        '---\nWork',
        'hooks: {}\n---\nWork',
      ),
    },
    'o/r',
    'sha',
  )
  expect(checkout).toHaveLength(3)
  const blocked = checkout.find((s) => s.name === 'x')!
  expect(blocked).toMatchObject({ blocked: true, files: {} })
  expect(checkout.find((s) => s.name === 'other')).toMatchObject({ blocked: true })
  const choice = { role: 'builder' as const, repository: null, enabled: true }
  for (const enabled of [false, true]) {
    const catalog = {
      sources: [source],
      choices: [
        { ...choice, id: x.id },
        { ...choice, repository: 'o/r', id: blocked.id, enabled },
      ],
    }
    const selected = selectedSkills(catalog, checkout, 'o/r', 'builder', true)
    expect(selected.map((s) => s.name)).toEqual(['builder', 'x', 'good'])
    expect(selected[1]).toBe(x)
    expect(Object.keys(selected[2].files)).toEqual(['SKILL.md'])
  }
})

it.each(SKILL_ROLES)('keeps a local %s disable across delivery spelling changes', (role) => {
  const global = { id: x.id, repository: null, role, enabled: true }
  const catalog = {
    sources: [source],
    choices: [global, { ...global, repository: 'Org/App', enabled: false }],
  }
  expect(selectedSkills(catalog, [], 'org/app', role, true)).not.toContain(x)
})

it('matches only the repository portion of a saved skill id without case', () => {
  const skill = { ...x, id: 'registered:org/tools/Skills:Demo/' }
  const choice = {
    id: 'registered:Org/Tools/Skills:Demo/',
    role: 'builder' as const,
    enabled: true,
    repository: null,
  }
  const catalog = { sources: [{ ...source, bundles: [skill] }], choices: [choice] }
  expect(selectedSkills(catalog, [], 'o/r', 'builder', true)).toContain(skill)
  choice.id = 'registered:Org/Tools/skills:Demo/'
  expect(selectedSkills(catalog, [], 'o/r', 'builder', true)).not.toContain(skill)
})
