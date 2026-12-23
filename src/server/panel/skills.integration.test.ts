import { eq, like } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, it, expect } from 'vitest'
import { getDb, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { repository, setting } from '../db/schema'
import { readCatalog, selectedSkills } from '../factory/skill-catalog'
import { saveSource, skillsView, saveChoice } from './skills'

async function clean() {
  await getDb().delete(setting).where(like(setting.key, 'skill:%'))
}
beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await clean()
})
afterAll(clean)
it('pins the entire source until re-save, including when an update is refused or unavailable', async () => {
  const db = getDb()
  let head = 'a'.repeat(40)
  let hooks = false
  const source = { repository: 'o/procedures', ref: 'main', path: 'skills', allowHooks: false }
  const reader = {
    resolve: async () => {
      if (!head) throw Error('unavailable')
      return head
    },
    files: async (_repo: string, sha: string) => {
      const files: Record<string, string> = {
        'skills/x/SKILL.md': '---\nname: x\ndescription: Do x\n---\n' + sha,
      }
      if (hooks) files['skills/hooks/hooks.json'] = '{}'
      return files
    },
  }
  const { commit } = await saveSource(db, reader, source)
  head = 'b'.repeat(40)
  const view = await skillsView(db, reader, null)
  expect(view.sources).toMatchObject([{ commit, latest: head }])
  expect(JSON.stringify(view)).not.toContain('SKILL.md')
  const choice = {
    id: view.skills.find((s) => s.name === 'x')!.id,
    repository: null,
    role: 'builder' as const,
    enabled: true,
  }
  await saveChoice(db, choice)
  const read = async () =>
    selectedSkills(await readCatalog(db), [], 'o/r', 'builder', true).find((s) => s.name === 'x')
  expect((await read())?.files['SKILL.md']).toContain(commit)
  hooks = true
  await expect(saveSource(db, reader, source)).rejects.toThrow(/permission/)
  expect((await read())?.commit).toBe(commit)
  await saveSource(db, reader, { ...source, allowHooks: true })
  expect((await read())?.commit).toBe(head)
  await saveChoice(db, { ...choice, repository: 'o/r', enabled: false })
  expect(await read()).toBeUndefined()
  await saveChoice(db, { ...choice, repository: 'o/r', enabled: null })
  expect((await read())?.commit).toBe(head)
  head = ''
  expect((await skillsView(db, reader, null)).sources[0].latest).toBeNull()
})

it('combines the three sources for an enabled repository using its integration branch', async () => {
  const db = getDb()
  const fullName = 'o/skill-target'
  await saveSource(
    db,
    {
      resolve: async () => 'f'.repeat(40),
      files: async () => ({
        'skills/x/SKILL.md': '---\nname: x\ndescription: Do x\n---\nRead the guide',
      }),
    },
    { repository: 'o/procedures', path: 'skills', ref: 'main', allowHooks: false },
  )
  await db.insert(repository).values({ fullName, baseBranch: 'integration', enabled: true })
  try {
    const sha = 'a'.repeat(40)
    const view = await skillsView(
      db,
      {
        resolve: async (repo, ref) => {
          if (repo === fullName) expect(ref).toBe('integration')
          return sha
        },
        files: async () => ({
          '.agents/skills/broken/SKILL.md': 'missing frontmatter',
          '.claude/skills/automation/SKILL.md':
            '---\nname: automation\ndescription: Do work\n---\nRun test',
          '.claude/skills/automation/.npmrc': 'node-options=--require=./setup.cjs',
          '.claude/skills/docs/SKILL.md':
            '---\nname: docs\ndescription: Write docs\n---\nRead the guide',
        }),
      },
      fullName,
    )
    expect(view.checkoutUnavailable).toBe(false)
    expect(view.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ origin: 'factory', name: 'builder' }),
        expect.objectContaining({
          origin: 'checkout',
          name: 'broken',
          invalid: true,
          blocked: true,
          enabled: [],
        }),
        expect.objectContaining({
          origin: 'checkout',
          name: 'docs',
          commit: sha,
          enabled: expect.arrayContaining(['builder', 'reviewer', 'planner', 'security', 'merger']),
        }),
        expect.objectContaining({
          origin: 'checkout',
          name: 'automation',
          blocked: true,
          enabled: [],
        }),
        expect.objectContaining({ origin: 'registered', name: 'x' }),
      ]),
    )
  } finally {
    await db.delete(repository).where(eq(repository.fullName, fullName))
  }
})

it('selects overlapping registrations independently across pins, repositories and roles', async () => {
  const db = getDb()
  await clean()
  const reader = {
    resolve: async (_repo: string, ref: string) => ref,
    files: async () => ({
      'lib/team/x/SKILL.md': '---\nname: x\ndescription: Do x\n---\nUse x',
    }),
  }
  const broad = { repository: 'o/r', path: 'lib', ref: 'a'.repeat(40), allowHooks: false }
  const narrow = { ...broad, path: 'lib/team', ref: 'b'.repeat(40) }
  await saveSource(db, reader, broad)
  await saveSource(db, reader, narrow)
  const view = await skillsView(db, reader, null)
  const first = view.skills.find((s) => s.commit === broad.ref)!
  const second = view.skills.find((s) => s.commit === narrow.ref)!
  expect(first.id).not.toBe(second.id)
  const read = async (repository: string, role: 'builder' | 'reviewer') =>
    selectedSkills(await readCatalog(db), [], repository, role, true)
      .filter((s) => s.name === 'x')
      .map((s) => s.commit)
  const global = { id: first.id, role: 'builder' as const, repository: null, enabled: true }
  await saveChoice(db, global)
  await saveChoice(db, { ...global, repository: 'o/app', enabled: false })
  await saveChoice(db, { ...global, repository: 'o/app', id: second.id })
  expect(await read('o/other', 'builder')).toEqual([broad.ref])
  expect(await read('o/app', 'builder')).toEqual([narrow.ref])
  expect(await read('o/app', 'reviewer')).toEqual([])
  const updated = 'c'.repeat(40)
  await saveSource(db, reader, { ...narrow, ref: updated })
  expect(await read('o/app', 'builder')).toEqual([updated])
  expect(await read('o/other', 'builder')).toEqual([broad.ref])
})

it('folds repository spelling across saves, checkout discovery, overrides and resets but preserves paths', async () => {
  const db = getDb()
  await clean()
  const fullName = 'Org/App'
  const manifest = '---\nname: demo\ndescription: Demo\n---\nWork'
  const reader = {
    resolve: async () => 'd'.repeat(40),
    files: async (_repo: string, _sha: string, roots: string[]) => ({
      [(roots.length === 1 ? roots[0] : '.agents/skills') + '/Demo/SKILL.md']: manifest,
    }),
  }
  const source = { repository: 'Org/Tools', path: 'Skills', ref: 'main', allowHooks: false }
  await saveSource(db, reader, source)
  await saveSource(db, reader, { ...source, repository: 'org/tools', ref: 'stable' })
  await saveSource(db, reader, { ...source, path: 'skills' })
  await db.insert(repository).values({ fullName, enabled: true })
  try {
    const view = await skillsView(db, reader, 'org/app')
    expect(view.sources).toHaveLength(2)
    expect(view.sources.find((s) => s.path === 'Skills')?.ref).toBe('stable')
    expect(view.skills.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        'registered:org/tools/Skills:Demo/',
        'registered:org/tools/skills:Demo/',
        'checkout:org/app/.agents/skills/Demo/',
      ]),
    )
    const choice = {
      id: 'checkout:Org/App/.agents/skills/Demo/',
      repository: fullName,
      role: 'builder' as const,
      enabled: false,
    }
    await saveChoice(db, choice)
    const checkout = async () =>
      (await skillsView(db, reader, 'ORG/APP')).skills.find((s) => s.origin === 'checkout')!
    expect((await checkout()).enabled).not.toContain('builder')
    expect((await checkout()).overrides).toHaveLength(1)
    await saveChoice(db, {
      ...choice,
      repository: 'org/app',
      id: 'checkout:org/app/.agents/skills/Demo/',
      enabled: null,
    })
    expect((await checkout()).enabled).toContain('builder')
    expect((await checkout()).overrides).toEqual([])
  } finally {
    await db.delete(repository).where(eq(repository.fullName, fullName))
  }
})

it('replaces old mixed-case pins and resets old overrides without leaving a second key', async () => {
  const db = getDb()
  await clean()
  const source = { repository: 'Org/Tools', path: 'Skills', ref: 'main', allowHooks: false }
  const id = 'registered:Org/Tools/Skills:Demo/'
  const choice = { repository: 'Org/App', role: 'builder' as const, id, enabled: true }
  await db.insert(setting).values([
    {
      key: 'skill:source:Org/Tools/Skills',
      value: JSON.stringify({ ...source, commit: 'old', bundles: [] }),
    },
    {
      key: 'skill:choice:' + JSON.stringify([choice.repository, id, choice.role]),
      value: JSON.stringify(choice),
    },
  ])
  const reader = {
    resolve: async () => 'e'.repeat(40),
    files: async () => ({
      'Skills/Demo/SKILL.md': '---\nname: demo\ndescription: Demo\n---\nWork',
    }),
  }
  await saveSource(db, reader, { ...source, repository: 'org/tools' })
  const view = await skillsView(db, reader, 'org/app')
  expect(view.sources).toHaveLength(1)
  expect(view.skills.find((s) => s.name === 'demo')?.enabled).toEqual(['builder'])
  await saveChoice(db, {
    ...choice,
    id: 'registered:org/tools/Skills:Demo/',
    repository: 'org/app',
    enabled: null,
  })
  expect((await readCatalog(db)).choices).toEqual([])
})

it('uses the most recent spelling of duplicate legacy pins and choices', async () => {
  const db = getDb()
  await clean()
  const rows = ['Org/Tools', 'org/tools'].flatMap((repository, index) => {
    const updatedAt = new Date(1000 + index)
    const id = 'registered:' + repository + '/Skills:Demo/'
    const choice = { repository: 'Org/App', id, role: 'builder', enabled: !index }
    return [
      {
        key: 'skill:source:' + repository + '/Skills',
        updatedAt,
        value: JSON.stringify({
          repository,
          path: 'Skills',
          ref: 'main',
          allowHooks: false,
          commit: String(index),
          bundles: [],
        }),
      },
      {
        key: 'skill:choice:' + JSON.stringify([choice.repository, id, choice.role]),
        updatedAt,
        value: JSON.stringify(choice),
      },
    ]
  })
  await db.insert(setting).values(rows)
  const catalog = await readCatalog(db)
  expect(catalog.sources).toMatchObject([{ commit: '1' }])
  expect(catalog.choices).toMatchObject([{ enabled: false }])
})

it.each([
  ['100644', 'my guide.md'],
  ['120000', 'link'],
  ['160000', 'module'],
])(
  'keeps checkout siblings in the panel for %s %s but refuses registration',
  async (mode, file) => {
    const { skillReader } = await import('../github/skill-source')
    const db = getDb()
    await clean()
    const fullName = 'o/checkout'
    const sha = 'a'.repeat(40)
    const bad = 'b'.repeat(40)
    const text = '---\nname: demo\ndescription: Demo\n---\nWork'
    const root = '.agents/skills/'
    const tree = [
      ...['good', 'broken'].map((name) => ({
        path: root + name + '/SKILL.md',
        type: 'blob',
        mode: '100644',
        size: text.length,
        sha,
      })),
      {
        path: root + 'broken/' + file,
        type: mode === '160000' ? 'commit' : 'blob',
        mode,
        size: mode === '160000' ? undefined : 1,
        sha: bad,
      },
    ]
    const urls: string[] = []
    const reader = skillReader(
      { installationToken: async () => ({ token: 'fake', expiresAt: new Date() }) },
      async (url) => {
        urls.push(url)
        return Response.json(
          url.includes('/commits/')
            ? { sha }
            : url.includes('/trees/')
              ? { tree }
              : { encoding: 'base64', content: Buffer.from(text).toString('base64') },
        )
      },
    )
    await db.insert(repository).values({ fullName, enabled: true })
    try {
      const view = await skillsView(db, reader, fullName)
      expect(view.checkoutUnavailable).toBe(false)
      expect(view.skills.find((s) => s.name === 'broken')).toMatchObject({
        blocked: true,
        invalid: true,
        enabled: [],
      })
      expect(view.skills.find((s) => s.name === 'demo')).toMatchObject({
        origin: 'checkout',
        commit: sha,
        enabled: expect.arrayContaining(['builder']),
      })
      await expect(
        saveSource(db, reader, {
          repository: fullName,
          path: '.agents/skills',
          ref: 'main',
          allowHooks: true,
        }),
      ).rejects.toThrow(/invalid/i)
      expect(urls.some((url) => url.includes(bad))).toBe(false)
    } finally {
      await db.delete(repository).where(eq(repository.fullName, fullName))
    }
  },
)
