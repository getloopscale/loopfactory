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
