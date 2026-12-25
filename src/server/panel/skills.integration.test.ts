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
  await getPool().query("insert into repository(full_name,enabled) values ('o/r',true),($1,true)", [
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
      commitOf: async (_repo: string, _token: string, _ref: string) => head,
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
  const { access, save, queued, move } = fixture()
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
  expect(await evaluateConfiguration(db, queued[1], evaluate, undefined, access)).toBe(true)
  move()
  await save({ version: 2, source })
  expect((await candidate(db, queued[2])).digest).not.toBe(first.digest)
  expect(await evaluateConfiguration(db, queued[2], async () => {}, undefined, access)).toBe(false)
  expect((await activeSkills(db, FACTORY_REPOSITORY)).sources[0].commit).toBe('a'.repeat(40))
})

it('keeps refused checkout entries visible and pins the factory checkout into the measured revision', async () => {
  const { access, save, queued, move } = fixture()
  const good = '.agents/skills/x/SKILL.md'
  const bad = '.claude/skills/bad/SKILL.md'
  access.api.filePaths = async () => [bad, good]
  const read = access.api.readFile
  access.api.readFile = async (repo, token, path, commit) =>
    path === bad ? 'invalid' : read(repo, token, path, commit)
  const db = getDb()
  const view = await skillsView(db, access, FACTORY_REPOSITORY)
  expect(view.checkoutUnavailable).toBe(false)
  expect(view.entries.find((s) => s.name === 'bad')).toMatchObject({ refused: true, active: [] })
  const id = 'checkout:' + FACTORY_REPOSITORY + '/' + good
  expect(view.entries.find((s) => s.id === id)).toMatchObject({ global: ['builder'], active: [] })
  await save({ version: 0, scope: FACTORY_REPOSITORY, id, roles: ['reviewer'] })
  move()
  const pending = await candidate(db, queued[0])
  expect(pending.checkout.find((s) => s.id === id)?.files['SKILL.md']).toContain('a'.repeat(40))
  expect(
    selectSkills(pending.skills, pending.target, 'reviewer', pending.checkout).map((s) => s.name),
  ).toEqual(['reviewer', 'x'])
  expect(
    selectSkills(pending.skills, pending.target, 'builder', pending.checkout).map((s) => s.name),
  ).toEqual(['builder'])
  await save({ version: 1, scope: FACTORY_REPOSITORY, id, roles: ['reviewer'] })
  expect((await candidate(db, queued[1])).checkout.find((s) => s.id === id)?.commit).toBe(
    'b'.repeat(40),
  )
  await save({
    version: 2,
    scope: FACTORY_REPOSITORY,
    id: 'checkout:' + FACTORY_REPOSITORY + '/' + bad,
    roles: [],
  })
  const updated = await skillsView(db, access, FACTORY_REPOSITORY)
  expect(updated.entries.find((s) => s.name === 'bad')?.override).toEqual([])
  expect(
    await evaluateConfiguration(
      db,
      queued[2],
      async (revision, digest) => {
        await measured(db, revision, digest)
        await getPool().query(
          "update configuration_revision set value=jsonb_set(value,'{evaluationCheckout}','[]') where id=$1",
          [revision],
        )
      },
      undefined,
      access,
    ),
  ).toBe(false)
})

it('does not enqueue an assignment for a missing factory checkout skill', async () => {
  const { save, queued } = fixture()
  await expect(
    save({
      version: 0,
      scope: FACTORY_REPOSITORY,
      id: 'checkout:' + FACTORY_REPOSITORY + '/.agents/skills/gone/SKILL.md',
      roles: ['builder'],
    }),
  ).rejects.toThrow(/Unknown skill/)
  expect(queued).toEqual([])
})

it('cannot measure a saved skill revision whose checkout snapshot went missing', async () => {
  const { save, queued } = fixture()
  await save({ version: 0, source })
  await getPool().query(
    "update configuration_revision set value=value-'evaluationCheckout' where id=$1",
    [queued[0]],
  )
  await expect(candidate(getDb(), queued[0])).rejects.toThrow(/checkout snapshot/)
})

it.each(['*', 'o/r'])(
  'refuses a %s assignment that conflicts with a checkout skill',
  async (scope) => {
    const { access, save } = fixture()
    const list = access.api.filePaths
    access.api.filePaths = async (repo) =>
      repo === 'o/r' ? ['.agents/skills/x/SKILL.md'] : list(repo)
    await save({ version: 0, source })
    const view = await skillsView(getDb(), access, 'o/r')
    const id = view.entries.find((s) => s.source === 'team/skills:skills')!.id
    await expect(save({ version: 1, scope, id, roles: ['builder'] })).rejects.toThrow(/same name/)
    await save({
      version: 1,
      scope: 'o/r',
      id: 'checkout:o/r/.agents/skills/x/SKILL.md',
      roles: [],
    })
    await save({ version: 2, scope, id, roles: ['builder'] })
  },
)

it('rejects activation when the integration checkout changes during measurement', async () => {
  const { access, queued, save, move } = fixture()
  const path = '.agents/skills/x/SKILL.md'
  access.api.filePaths = async () => [path]
  const db = getDb()
  await save({
    version: 0,
    scope: FACTORY_REPOSITORY,
    id: 'checkout:' + FACTORY_REPOSITORY + '/' + path,
    roles: ['reviewer'],
  })
  expect(
    await evaluateConfiguration(
      db,
      queued[0],
      async (id, digest) => {
        await measured(db, id, digest)
        move()
      },
      undefined,
      access,
    ),
  ).toBe(false)
  expect((await activeSkills(db, FACTORY_REPOSITORY)).version).toBe(0)
})

it('withholds changed checkout content from active factory assignments and the effective column', async () => {
  const { access, queued, save, move } = fixture()
  const path = '.agents/skills/x/SKILL.md'
  access.api.filePaths = async () => [path]
  const db = getDb()
  const id = 'checkout:' + FACTORY_REPOSITORY + '/' + path
  await save({ version: 0, scope: FACTORY_REPOSITORY, id, roles: ['reviewer'] })
  expect(
    await evaluateConfiguration(
      db,
      queued[0],
      (key, digest) => measured(db, key, digest),
      undefined,
      access,
    ),
  ).toBe(true)
  const config = await activeSkills(db, FACTORY_REPOSITORY)
  const [original] = config.evaluationCheckout!
  const selected = (files: Record<string, string>) =>
    selectSkills(config, FACTORY_REPOSITORY, 'reviewer', [
      { ...original, files, commit: 'b'.repeat(40) },
    ]).map((s) => s.name)
  expect(selected(original.files)).toEqual(['reviewer', 'x'])
  expect(selected({ ...original.files, 'steps.md': 'changed' })).toEqual(['reviewer'])
  move()
  expect(
    (await skillsView(db, access, FACTORY_REPOSITORY)).entries.find((s) => s.id === id)?.active,
  ).toEqual([])
  await getPool().query(
    "update configuration_revision set value=value-'evaluationCheckout' where id=$1",
    [queued[0]],
  )
  const legacy = await activeSkills(db, FACTORY_REPOSITORY)
  expect(
    selectSkills(legacy, FACTORY_REPOSITORY, 'reviewer', [original]).map((s) => s.name),
  ).toEqual(['reviewer'])
})

it('withholds factory checkout skills before, during and after a failed first evaluation', async () => {
  const { access, save, queued } = fixture()
  const db = getDb()
  const path = '.agents/skills/x/SKILL.md'
  access.api.filePaths = async () => [path]
  const check = async () => {
    const view = await skillsView(db, access, FACTORY_REPOSITORY)
    const x = view.entries.find((entry) => entry.name === 'x')!
    expect(x.active).toEqual([])
    const config = await activeSkills(db, FACTORY_REPOSITORY)
    expect(config.evaluationCheckout).toEqual([])
    return x.id
  }
  const id = await check()
  await save({ version: 0, scope: FACTORY_REPOSITORY, id, roles: ['builder'] })
  await check()
  expect(await evaluateConfiguration(db, queued[0], async () => {}, undefined, access)).toBe(false)
  await check()
})

it('saves a pin and global roles without reading a disabled project missing its integration branch', async () => {
  const { access, save, queued } = fixture()
  await getPool().query("insert into repository(full_name) values ('gone/project')")
  const read = access.github.installationToken
  access.github.installationToken = async (repo) => {
    if (repo === 'gone/project') throw new Error('missing workspace')
    return read(repo)
  }
  await save({ version: 0, source })
  const view = await skillsView(getDb(), access, 'o/r')
  const id = view.entries.find((entry) => entry.name === 'x')!.id
  await save({ version: 1, scope: '*', id, roles: ['builder', 'merger', 'security'] })
  expect(queued).toHaveLength(2)
  const updated = await skillsView(getDb(), access, 'o/r')
  expect(updated.entries.find((entry) => entry.id === id)?.active).toEqual([
    'builder',
    'merger',
    'security',
  ])
  await expect(candidate(getDb(), queued[0])).rejects.toThrow(/pending/)
  expect((await candidate(getDb(), queued[1])).skills.assignments['*'][id]).toEqual([
    'builder',
    'merger',
    'security',
  ])
})

it('supersedes pending factory settings even when a disabled factory can no longer be read', async () => {
  const { access, save, queued } = fixture()
  await save({ version: 0, source })
  await getPool().query('update repository set enabled=false where full_name=$1', [
    FACTORY_REPOSITORY,
  ])
  const read = access.github.installationToken
  access.github.installationToken = async (repo) => {
    if (repo === FACTORY_REPOSITORY) throw new Error('missing workspace')
    return read(repo)
  }
  await save({ version: 1, scope: '*', id: 'factory/builder', roles: [] })
  expect(queued).toHaveLength(1)
  await expect(candidate(getDb(), queued[0])).rejects.toThrow(/pending/)
  expect((await activeSkills(getDb(), FACTORY_REPOSITORY)).evaluationCheckout).toEqual([])
})

it.each(['topic/guide', 'v1.2.0', 'a'.repeat(40)])(
  'pins and displays GitHub ref %s at the saved directory',
  async (ref) => {
    const { access, save } = fixture()
    const commit = vi.spyOn(access.api, 'commitOf')
    await save({ version: 0, source: { ...source, ref } })
    expect(commit).toHaveBeenCalledWith(source.repository, source.repository, ref)
    const view = await skillsView(getDb(), access, 'o/r')
    expect(view.sources).toMatchObject([{ ...source, ref, commit: 'a'.repeat(40) }])
    expect(view.entries.find((s) => s.name === 'x')).toMatchObject({
      source: 'team/skills:skills',
      commit: 'a'.repeat(40),
    })
  },
)

it('keeps the delivered name and pin visible when a same-path rename is pending or fails', async () => {
  const { access, save, queued, move } = fixture()
  const db = getDb()
  await save({ version: 0, source })
  const id = 'team/skills:skills//x/SKILL.md'
  await save({ version: 1, scope: '*', id, roles: ['builder'] })
  const evaluate = async (revision: number, digest: string) => measured(db, revision, digest)
  expect(await evaluateConfiguration(db, queued[1], evaluate, undefined, access)).toBe(true)
  move()
  access.api.readFile = async () => '---\nname: renamed\ndescription: example\n---\nUpdated'
  await save({ version: 2, source })
  const check = async (state: string) => {
    const view = await skillsView(db, access, FACTORY_REPOSITORY)
    expect(view.evaluation).toBe(state)
    expect(view.entries.find((e) => e.id === id)).toMatchObject({
      name: 'renamed',
      commit: 'b'.repeat(40),
      activeName: 'x',
      activeCommit: 'a'.repeat(40),
      active: ['builder'],
    })
  }
  await check('pending')
  expect(await evaluateConfiguration(db, queued[2], async () => {}, undefined, access)).toBe(false)
  await check('failed')
})

it.each(['*', 'o/r'])(
  'repairs independent checkout collisions one at a time in %s',
  async (scope) => {
    const { access, save } = fixture()
    const paths = ['.agents', '.claude'].flatMap((root) =>
      ['build', 'test'].map((name) => root + '/skills/' + name + '/SKILL.md'),
    )
    access.api.filePaths = async (repo) => (repo === 'o/r' ? paths : [])
    access.api.readFile = async (_repo, _token, path) =>
      '---\nname: ' + path.split('/')[2] + '\ndescription: example\n---\nbody'
    const id = (index: number) => 'checkout:o/r/' + paths[index]
    const db = getDb()
    await save({ version: 0, scope, id: id(0), roles: [] })
    const view = await skillsView(db, access, 'o/r')
    expect(view.entries.find((s) => s.id === id(1))).toMatchObject({ conflicts: ['builder'] })
    await expect(save({ version: 1, scope, id: id(0), roles: ['builder'] })).rejects.toThrow(
      /same name/,
    )
    await save({ version: 1, scope, id: id(3), roles: ['reviewer'] })
    const updated = await skillsView(db, access, 'o/r')
    const active = (index: number) => updated.entries.find((s) => s.id === id(index))?.active
    expect(paths.map((_, i) => active(i))).toEqual([[], ['builder'], ['builder'], ['reviewer']])
    await expect(save({ version: 2, scope, id: id(3), roles: null })).rejects.toThrow(/same name/)
  },
)

it.each(['skills', 'skills/x'])(
  'assigns overlapping pins independently, starting with %s',
  async (path) => {
    const { access, save, move, queued } = fixture()
    const db = getDb()
    const other = path === 'skills' ? 'skills/x' : 'skills'
    await save({ version: 0, source: { ...source, path } })
    const first = (await skillsView(db, access, 'o/r')).entries.find((e) => e.name === 'x')!
    await save({ version: 1, scope: '*', id: first.id, roles: ['builder'] })
    const evaluate = async (revision: number, digest: string) => measured(db, revision, digest)
    expect(await evaluateConfiguration(db, queued[1], evaluate, undefined, access)).toBe(true)
    move()
    await save({ version: 2, source: { ...source, path: other } })
    const pending = await skillsView(db, access, FACTORY_REPOSITORY)
    const second = pending.entries.find((e) => e.source === 'team/skills:' + other)!
    expect(second.id).not.toBe(first.id)
    expect(second).toMatchObject({ global: [], active: [], commit: 'b'.repeat(40) })
    expect(pending.entries.find((e) => e.id === first.id)).toMatchObject({
      active: ['builder'],
      activeCommit: 'a'.repeat(40),
    })
    await save({ version: 3, scope: 'o/r', id: second.id, roles: ['reviewer', 'security'] })
    await expect(
      save({ version: 4, scope: 'o/r', id: second.id, roles: ['builder'] }),
    ).rejects.toThrow(/same name/)
    await save({ version: 4, source: { ...source, path } })
    const config = await activeSkills(db, 'o/r')
    const selected = (role: 'builder' | 'reviewer' | 'security') =>
      selectSkills(config, 'o/r', role)
        .filter((s) => s.name === 'x')
        .map((s) => s.id)
    expect(selected('builder')).toEqual([first.id])
    expect(selected('reviewer')).toEqual([second.id])
    expect(selected('security')).toEqual([second.id])
    const view = await skillsView(db, access, 'o/r')
    expect(view.entries.find((e) => e.id === second.id)).toMatchObject({
      override: ['reviewer', 'security'],
      active: ['reviewer', 'security'],
    })
  },
)

it('preserves unambiguous legacy assignments across saved, pending and active catalogs', async () => {
  const { access, save, queued } = fixture()
  const db = getDb()
  await save({ version: 0, source })
  const { skills } = await candidate(db, queued[0])
  const pin = skills.sources[0].skills[0]
  const old = pin.source + '/x/SKILL.md'
  pin.id = old
  skills.assignments = { '*': { [old]: ['builder'] }, 'o/r': { [old]: ['planner'] } }
  const { evaluationCheckout, ...saved } = skills
  await getPool().query("update setting set value=$1 where key='skills.catalog'", [
    JSON.stringify(saved),
  ])
  await getPool().query('update configuration_revision set value=$1 where id=$2', [
    JSON.stringify({ ...saved, evaluationCheckout }),
    queued[0],
  ])
  const current = (await candidate(db, queued[0])).skills
  const id = current.sources[0].skills[0].id
  expect(id).not.toBe(old)
  expect(current.assignments['*'][id]).toEqual(['builder'])
  const evaluate = async (revision: number, digest: string) => measured(db, revision, digest)
  expect(await evaluateConfiguration(db, queued[0], evaluate, undefined, access)).toBe(true)
  for (const [repo, role] of [
    [FACTORY_REPOSITORY, 'builder'],
    ['o/r', 'planner'],
  ] as const) {
    const view = await skillsView(db, access, repo)
    expect(view.entries.find((e) => e.id === id)).toMatchObject({ active: [role] })
  }
  await save({ version: 1, source: { ...source, path: 'skills/x' } })
  const view = await skillsView(db, access, 'o/r')
  expect(view.entries.find((e) => e.source === 'team/skills:skills/x')?.active).toEqual([])
})

it('does not grant either overlapping pin an ambiguous legacy assignment', async () => {
  const { access, save, queued } = fixture()
  const db = getDb()
  await save({ version: 0, source })
  const { skills } = await candidate(db, queued[0])
  const parent = skills.sources[0]
  const skill = parent.skills[0]
  const old = skill.source + '/x/SKILL.md'
  skill.id = old
  const child = { ...parent, path: 'skills/x', skills: [{ ...skill, source: skill.source + '/x' }] }
  const saved = {
    version: 1,
    sources: [parent, child],
    assignments: { '*': { [old]: ['builder'] } },
  }
  await getPool().query("update setting set value=$1 where key='skills.catalog'", [
    JSON.stringify(saved),
  ])
  const entries = (await skillsView(db, access, 'o/r')).entries.filter((e) => e.name === 'x')
  expect(new Set(entries.map((e) => e.id)).size).toBe(2)
  expect(entries.map((e) => e.global)).toEqual([[], []])
  await save({ version: 1, scope: '*', id: entries[1].id, roles: ['builder'] })
  expect(selectSkills(await activeSkills(db, 'o/r'), 'o/r', 'builder').map((s) => s.id)).toEqual([
    'factory/builder',
    entries[1].id,
  ])
})

it('allows global role removals with an unreadable enabled checkout but still checks additions and gates factory changes', async () => {
  const { access, save, queued } = fixture()
  await save({ version: 0, source })
  const id = 'team/skills:skills//x/SKILL.md'
  await save({ version: 1, scope: '*', id, roles: ['builder', 'security'] })
  const read = access.api.filePaths
  const calls: string[] = []
  access.api.filePaths = async (repo) => {
    calls.push(repo)
    if (repo === 'o/r') throw new Error('missing integration branch')
    return read(repo)
  }
  await save({ version: 2, scope: '*', id, roles: ['security'] })
  await save({ version: 3, scope: '*', id: 'factory/builder', roles: [] })
  expect(calls).not.toContain('o/r')
  const db = getDb()
  expect(selectSkills(await activeSkills(db, 'o/r'), 'o/r', 'builder')).toEqual([])
  expect(selectSkills(await activeSkills(db, 'o/r'), 'o/r', 'security').map((s) => s.name)).toEqual(
    ['x'],
  )
  expect(
    selectSkills(await activeSkills(db, FACTORY_REPOSITORY), FACTORY_REPOSITORY, 'builder'),
  ).toHaveLength(1)
  expect((await candidate(db, queued[3])).skills.assignments['*']['factory/builder']).toEqual([])
  await expect(save({ version: 4, scope: '*', id, roles: ['planner'] })).rejects.toThrow(
    /missing integration branch/,
  )
  await expect(
    save({ version: 4, scope: '*', id: 'factory/builder', roles: null }),
  ).rejects.toThrow(/missing integration branch/)
})

it('keeps factory removals gated when its own checkout cannot be read', async () => {
  const { access, save, queued } = fixture()
  access.api.filePaths = async () => {
    throw new Error('unreachable')
  }
  await save({ version: 0, scope: '*', id: 'factory/builder', roles: [] })
  const db = getDb()
  expect(selectSkills(await activeSkills(db, 'o/r'), 'o/r', 'builder')).toEqual([])
  expect(
    selectSkills(await activeSkills(db, FACTORY_REPOSITORY), FACTORY_REPOSITORY, 'builder'),
  ).toHaveLength(1)
  expect((await candidate(db, queued[0])).skills.assignments['*']['factory/builder']).toEqual([])
})
it('reads only the originating checkout and the factory when disabling a checkout skill globally', async () => {
  const { access, save } = fixture()
  await getPool().query("insert into repository(full_name,enabled) values ('gone/project',true)")
  const path = '.agents/skills/x/SKILL.md'
  access.api.filePaths = async (repo) => {
    if (repo === 'gone/project') throw new Error('unreachable')
    return repo === 'o/r' ? [path] : []
  }
  await save({ version: 0, scope: '*', id: 'checkout:o/r/' + path, roles: [] })
  expect(
    (await skillsView(getDb(), access, 'o/r')).entries.find((e) => e.name === 'x')?.active,
  ).toEqual([])
})
