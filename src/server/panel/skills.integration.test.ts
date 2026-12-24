import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { FACTORY_REPOSITORY } from '../evals/cases'
import { candidate, evaluateConfiguration, measured } from '../evals/configuration-check'
import { activeSkills, selectSkills } from '../factory/skill-catalog'
import { saveSkills, skillsView } from './skills'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query('truncate setting,repository restart identity cascade')
  await getPool().query("insert into repository(full_name) values ('o/r'),($1)", [
    FACTORY_REPOSITORY,
  ])
})
afterAll(() => getStorageManager().dispose())
const source = { repository: 'team/skills', ref: 'main', path: 'skills', allowHooks: false }
function fixture() {
  let head = 'a'.repeat(40)
  const access = {
    github: { installationToken: async (repo: string) => ({ token: repo, expiresAt: new Date() }) },
    api: {
      commitOf: async () => head,
      filePaths: async (repo: string) => (repo === source.repository ? ['skills/x/SKILL.md'] : []),
      readFile: async (_repo: string, _token: string, _path: string, commit: string) =>
        '---\nname: x\ndescription: example\n---\n' + commit,
    },
  }
  const queued: number[] = []
  const save = (change: Parameters<typeof saveSkills>[2]) =>
    saveSkills(getDb(), access, change, async (id) => queued.push(id))
  return {
    access,
    queued,
    save,
    move: () => {
      head = 'b'.repeat(40)
    },
  }
}
it('shows drift without following it and keeps repository overrides across repins', async () => {
  const { access, save, move } = fixture()
  await save({ version: 0, source })
  move()
  const view = await skillsView(getDb(), access, 'o/r')
  expect(view.sources[0]).toMatchObject({ commit: 'a'.repeat(40), latest: 'b'.repeat(40) })
  const id = view.entries.find((e) => e.name === 'x')!.id
  await save({ version: 1, scope: '*', id, roles: ['builder'] })
  const selected = async () =>
    selectSkills(await activeSkills(getDb(), 'o/r'), 'o/r', 'builder').find((s) => s.name === 'x')
  expect((await selected())?.files['SKILL.md']).toContain('a'.repeat(40))
  await save({ version: 2, scope: 'o/r', id, roles: [] })
  await save({ version: 3, source })
  expect(await selected()).toBeUndefined()
  await save({ version: 4, scope: 'o/r', id, roles: null })
  expect((await selected())?.commit).toBe('b'.repeat(40))
  await expect(save({ version: 3, source })).rejects.toThrow(/changed/)
})
it('activates only a measured factory skill revision and retains it on failure', async () => {
  const { save, queued, move } = fixture()
  const db = getDb()
  await save({ version: 0, source })
  const first = await candidate(db, queued[0])
  expect(first.skills.sources[0].commit).toBe('a'.repeat(40))
  await save({
    version: 1,
    scope: '*',
    id: first.skills.sources[0].skills[0].id,
    roles: ['builder'],
  })
  await expect(candidate(db, queued[0])).rejects.toThrow(/pending/)
  expect((await activeSkills(db, FACTORY_REPOSITORY)).sources).toHaveLength(0)
  const evaluate = vi.fn(async (id: number, digest: string) => measured(db, id, digest))
  expect(await evaluateConfiguration(db, queued[1], evaluate)).toBe(true)
  move()
  await save({ version: 2, source })
  expect((await candidate(db, queued[2])).digest).not.toBe(first.digest)
  expect(await evaluateConfiguration(db, queued[2], async () => {})).toBe(false)
  expect((await activeSkills(db, FACTORY_REPOSITORY)).sources[0].commit).toBe('a'.repeat(40))
})
