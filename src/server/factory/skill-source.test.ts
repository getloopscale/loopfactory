import { expect, it, vi } from 'vitest'
import { bundles, readSource } from './skill-source'

const content = '---\nname: migrate\ndescription: Write a migration\n---\nRead the schema.'
const files = { 'migrate/SKILL.md': content, 'migrate/scripts/check.sh': 'echo ok' }
it('uses SDK frontmatter and keeps ordinary supporting files with the selected skill', () => {
  expect(bundles(files, 'team', 'abc')[0]).toMatchObject({
    name: 'migrate',
    files: { 'SKILL.md': content, 'scripts/check.sh': 'echo ok' },
  })
  expect(() => bundles({ ...files, '../x': 'x' }, 'team', 'abc')).toThrow(/Invalid/)
  expect(() => bundles({ 'bad/SKILL.md': 'bad' }, 'team', 'abc')).toThrow()
})
it.each([
  'hooks/hooks.json',
  '.claude/settings.json',
  'migrate/startup.sh',
  '.claude-plugin/plugin.json',
])('requires source permission for %s', (path) => {
  const tree = { ...files, [path]: '{"hooks":{}}' }
  expect(() => bundles(tree, 'team', 'abc')).toThrow(/Allow hooks/)
  expect(bundles(tree, 'team', 'abc', true)).toHaveLength(1)
})
it('refuses skill-local automatic actions and dynamic commands without permission', () => {
  for (const body of [content.replace('name:', 'hooks: {}\nname:'), content + ' !`echo run`']) {
    expect(() => bundles({ 'migrate/SKILL.md': body }, 'team', 'abc')).toThrow()
  }
})
it.each(['!`echo run`', '```!\necho run\n```'])(
  'requires explicit permission for dynamic command %s and refuses it in checkouts',
  (command) => {
    const body = content + '\n' + command
    const tree = { 'migrate/SKILL.md': body }
    expect(() => bundles(tree, 'team', 'abc', false)).toThrow(/Allow hooks/)
    expect(bundles(tree, 'team', 'abc', true)[0].files['SKILL.md']).toBe(body)
    expect(bundles(tree, 'checkout:o/r', 'abc', false, true)[0]).toMatchObject({
      refused: true,
      files: {},
    })
  },
)
it('reads the pinned tree and blobs even if a branch moves during the save', async () => {
  const spec = { repository: 'a/b', ref: 'main', path: 'skills', allowHooks: false }
  const api = {
    commitOf: vi.fn(async () => 'a'.repeat(40)),
    filePaths: vi.fn(async () => ['other', 'skills/migrate/SKILL.md']),
    readFile: vi.fn(async () => content),
  }
  const source = await readSource(api, 'token', spec)
  expect(api.filePaths).toHaveBeenCalledWith('a/b', 'token', source.commit, expect.any(Function))
  expect(api.readFile).toHaveBeenCalledExactlyOnceWith(
    'a/b',
    'token',
    'skills/migrate/SKILL.md',
    source.commit,
  )
  expect(source.skills[0].commit).toBe(source.commit)
  await expect(
    readSource(
      {
        ...api,
        filePaths: async (_r, _t, _sha, inspect) => {
          inspect?.('skills/link', '120000', 1)
          return []
        },
      },
      'token',
      spec,
    ),
  ).rejects.toThrow(/Unsupported/)
})

it('requires permission for manifest lifecycle scripts but allows an ordinary test script', () => {
  const tree = (scripts: Record<string, string>) => ({
    ...files,
    'package.json': JSON.stringify({ scripts }),
  })
  expect(() => bundles(tree({ postinstall: 'echo start' }), 'team', 'abc')).toThrow(/Allow hooks/)
  expect(bundles(tree({ test: 'echo ok' }), 'team', 'abc')).toHaveLength(1)
})

it('requires an explicit name and description even when the SDK infers the directory name', () => {
  for (const header of [
    'description: inferred',
    'name: migrate',
    'name: migrate\ndescription: 123',
  ]) {
    expect(() =>
      bundles({ 'migrate/SKILL.md': '---\n' + header + '\n---\nDo it' }, 'team', 'abc'),
    ).toThrow()
  }
})

it('quarantines a linked checkout file without fetching it or losing a sibling', async () => {
  const good = '.agents/skills/migrate/SKILL.md'
  const bad = '.agents/skills/bad/SKILL.md'
  const api: Parameters<typeof readSource>[0] = {
    commitOf: async () => 'abc',
    filePaths: async (_r, _t, _c, inspect) => {
      inspect?.(bad, '120000', 10)
      inspect?.(good, '100644', content.length)
      return [bad, good]
    },
    readFile: async (_r, _t, path) => {
      expect(path).toBe(good)
      return content
    },
  }
  const { skills } = await readSource(
    api,
    'token',
    { repository: 'o/r', ref: 'workspace', path: '', allowHooks: false },
    true,
  )
  expect(skills.find((s) => s.name === 'bad')?.refused).toBe(true)
  expect(skills.find((s) => s.name === 'migrate')?.files['SKILL.md']).toBe(content)
})

it.each(['count', 'bytes'])(
  'isolates checkout %s limits before reading blobs in GitHub and the sandbox',
  async (kind) => {
    const good = '.agents/skills/good/SKILL.md'
    const bad = '.agents/skills/bad/SKILL.md'
    const paths = [
      bad,
      ...Array.from({ length: kind === 'count' ? 128 : 2 }, (_, i) => '.agents/skills/bad/' + i),
      good,
    ]
    const entries = paths.map((path, i) => ({
      path,
      mode: '100644',
      sha: (i + 1).toString(16).padStart(40, '0'),
      size: kind === 'bytes' && !path.endsWith('.md') ? 300000 : content.length,
    }))
    const api: Parameters<typeof readSource>[0] = {
      commitOf: async () => 'abc',
      filePaths: async (_r, _t, _c, inspect) => {
        for (const e of entries) inspect?.(e.path, e.mode, e.size)
        return paths
      },
      readFile: async (_r, _t, path) => {
        expect(path).toBe(good)
        return content
      },
    }
    const spec = { repository: 'o/r', ref: 'workspace', path: '', allowHooks: false }
    const { skills } = await readSource(api, 't', spec, true)
    expect(skills.find((s) => s.name === 'bad')?.refused).toBe(true)
    expect(skills.find((s) => s.name === 'migrate')?.files['SKILL.md']).toBe(content)
    await expect(readSource(api, 't', spec)).rejects.toThrow()
    const { FakeBackend } = await import('./fake-sandbox')
    const { checkoutSkills } = await import('./skill-source')
    const backend = new FakeBackend((command) => {
      if (command.includes('ls-tree')) return { stdout: JSON.stringify({ sha: 'abc', entries }) }
      expect(command).toContain(entries.at(-1)!.sha)
      expect(command).not.toContain(entries[0].sha)
      return { stdout: JSON.stringify([content]) }
    })
    expect(await checkoutSkills(backend, '/work', 'o/r')).toEqual(skills)
  },
)

it('keeps the source directory boundary in registered IDs across repins', () => {
  const parent = bundles({ 'a/b/SKILL.md': content }, 'o/r:skills', 'one')[0]
  const child = bundles({ 'b/SKILL.md': content }, 'o/r:skills/a', 'one')[0]
  const leaf = bundles({ 'SKILL.md': content }, 'o/r:skills/a/b', 'one')[0]
  expect(new Set([parent.id, child.id, leaf.id]).size).toBe(3)
  expect(bundles({ 'b/SKILL.md': content }, 'o/r:skills/a', 'two')[0].id).toBe(child.id)
})
