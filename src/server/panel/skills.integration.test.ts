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
