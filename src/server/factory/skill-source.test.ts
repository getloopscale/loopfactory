import { expect, it } from 'vitest'
import { FakeBackend } from './fake-sandbox'
import { discoverBundles, checkoutSkills, MAX_BYTES } from './skill-source'

const manifest = '---\nname: x\ndescription: Do x\n---\nDo it.'
const files = { 'x/SKILL.md': manifest, 'x/scripts/manual.sh': 'echo hello' }
const load = (more: Record<string, string>, allow = false) =>
  discoverBundles({ ...files, ...more }, 'org/source', 'sha', 'registered', allow)
it('reads an SDK skill with its supporting files', async () => {
  expect(await load({})).toMatchObject([
    { name: 'x', files: { 'SKILL.md': manifest, 'scripts/manual.sh': 'echo hello' } },
  ])
})
it.each(['hooks/hooks.json', 'x/hooks/start.sh', 'x/.claude/settings.json'])(
  'requires permission for %s',
  async (path) => {
    await expect(load({ [path]: '{}' })).rejects.toThrow(/permission/)
    await expect(load({ [path]: '{}' }, true)).resolves.toHaveLength(1)
  },
)
it.each(['Current branch: !`git branch --show-current`', '```!\ngit status\n```'])(
  'requires hook permission for shell substitution in a skill body (%s)',
  async (body) => {
    const text = manifest + '\n' + body
    const tree = { 'x/SKILL.md': text }
    await expect(load(tree)).rejects.toThrow(/permission/)
    expect(await load(tree, true)).toMatchObject([{ files: { 'SKILL.md': text } }])
    const [checkout] = await discoverBundles(tree, 'o/r', 'sha', 'checkout')
    expect(checkout.blocked).toBe(true)
    expect(checkout.files).toEqual({})
  },
)
it('accepts a fenced command example without shell substitution', async () => {
  const text = manifest + '\n```bash\ngit status\n```'
  const tree = { 'x/SKILL.md': text }
  expect(await load(tree)).toMatchObject([{ files: { 'SKILL.md': text } }])
  const [checkout] = await discoverBundles(tree, 'o/r', 'sha', 'checkout')
  expect(checkout.files['SKILL.md']).toBe(text)
})
it('checks front matter and package lifecycle scripts before saving', async () => {
  await expect(
    load({ 'x/SKILL.md': manifest.replace('name: x', 'name: x\nhooks: {}') }),
  ).rejects.toThrow(/permission/)
  await expect(load({ '.claude-plugin/plugin.json': '{"hooks":"./start.json"}' })).rejects.toThrow(
    /permission/,
  )
  await expect(load({ '.claude-plugin/plugin.json': '{"name":"plain"}' })).resolves.toHaveLength(1)
  await expect(
    load({ 'x/package.json': '{"scripts":{"postinstall":"node setup"}}' }),
  ).rejects.toThrow(/permission/)
  await expect(load({ 'x/../y': 'hello' }, true)).rejects.toThrow(/Invalid/)
  await expect(load({ 'x/SKILL.md': 'bad' })).rejects.toThrow()
  await expect(load({ 'x/data': 'a'.repeat(MAX_BYTES) })).rejects.toThrow(/limit/)
})
it('reads checkout files by blob id and records HEAD', async () => {
  const sha = 'a'.repeat(40)
  const backend = new FakeBackend((cmd) => ({
    stdout: cmd.includes('ls-tree')
      ? '100644 blob ' + sha + '  ' + manifest.length + '\t.claude/skills/x/SKILL.md\0'
      : cmd.includes('rev-parse')
        ? sha
        : Buffer.from(manifest).toString('base64'),
  }))
  expect(await checkoutSkills(backend, '/repo', 'o/r')).toMatchObject([
    { name: 'x', commit: sha, origin: 'checkout', source: 'o/r/.claude/skills' },
  ])
})

it.each([
  'prepublishOnly',
  'dependencies',
  'predependencies',
  'postdependencies',
  'preversion',
  'version',
  'postversion',
  'prestart',
  'posttest',
])('requires permission for npm %s', async (event) => {
  const extra = { 'x/package.json': JSON.stringify({ scripts: { [event]: 'node setup' } }) }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
})
it('allows scripts that are run manually', async () => {
  await expect(
    load({ 'x/package.json': '{"scripts":{"lint":"eslint .","test":"vitest run"}}' }),
  ).resolves.toHaveLength(1)
})

it('refuses an ambiguous nested manifest even when hooks are allowed', async () => {
  await expect(load({ 'x/child/skill.md': manifest }, true)).rejects.toThrow(/manifest/)
})

it('requires permission for scripts npm runs around a custom command', async () => {
  const extra = {
    'x/package.json': JSON.stringify({ scripts: { lint: 'eslint .', prelint: 'node setup' } }),
  }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
})

it('requires permission for npm’s implicit native install', async () => {
  const extra = { 'x/package.json': '{}', 'x/binding.gyp': '{}' }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
})

it.each([
  ['package.json', '{"scripts":{"pnpm:devPreinstall":"node setup"}}'],
  ['package.yaml', 'scripts:\n  pnpm:devPreinstall: node setup'],
  ['package.json5', "{scripts: {'pnpm:devPreinstall': 'node setup',}}"],
  ['package.yaml', 'scripts:\n  postinstall: node setup'],
  ['package.json5', "{scripts: {prepare: 'node setup'}}"],
  ['.pnpmfile.cjs', 'module.exports = {}'],
  ['x/.pnpmfile.mjs', 'export default {}'],
  ['pnpm-workspace.yaml', 'pnpmfile: ./setup.cjs'],
  ['pnpm-workspace.yaml', 'configDependencies:\n  config-plugin: 1.0.0'],
  ['x/.npmrc', 'pnpmfile=./setup.cjs'],
])('requires permission for automatic pnpm hooks in %s (%s)', async (path, content) => {
  const extra = { [path]: content }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
})

it.each(['package.yaml', 'package.json5'])('checks implicit installs in %s', async (path) => {
  const extra = { ['x/' + path]: '{}', 'x/binding.gyp': '{}' }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
})

it('permits manual pnpm scripts and ordinary workspace settings', async () => {
  await expect(
    load({
      'package.yaml': 'scripts:\n  lint: eslint .',
      'x/package.json5': "{scripts: {docs: 'node scripts/manual.js'}}",
      'x/scripts/manual.js': 'console.log("docs")',
      'pnpm-workspace.yaml': 'packages: [x]',
      '.npmrc': 'save-exact=true',
    }),
  ).resolves.toHaveLength(1)
})

it('checks hooks through the same closing fence as the SDK', async () => {
  const extra = {
    'x/SKILL.md': manifest
      .replace('name: x', 'name: x\n---metadata: ok\nhooks: {}')
      .replaceAll('\n', '\r\n'),
  }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
  await expect(load({ 'x/SKILL.md': manifest + '\nhooks: {}' })).resolves.toHaveLength(1)
})

it.each([
  ['.yarnrc', 'yarn-path "./setup.js"'],
  ['.yarnrc.yml', 'yarnPath: ./setup.js'],
  ['.yarnrc.yml', 'plugins:\n  - path: ./plugin.cjs'],
])('requires permission for code loaded by %s (%s)', async (path, content) => {
  const extra = { ['x/' + path]: content }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
  await expect(load({ 'x/.yarnrc.yml': 'nodeLinker: node-modules' })).resolves.toHaveLength(1)
})

it.each([
  ['.npmrc', 'node-options=--require=./setup.cjs'],
  ['.npmrc', 'node-options = --import ./setup.mjs'],
  ['.npmrc', 'script-shell=./setup.sh'],
  ['.npmrc', '"node-options"=--require=./setup.cjs'],
  ['.npmrc', 'onload-script=./setup.cjs'],
  ['pnpm-workspace.yaml', 'nodeOptions: --require=./setup.cjs'],
  ['pnpm-workspace.yaml', 'scriptShell: ./setup.sh'],
  ['.yarnrc.yml', 'scriptShell: ./setup.sh'],
])('requires permission for automatic script configuration in %s (%s)', async (path, content) => {
  const extra = {
    ['x/' + path]: content,
    'x/package.json': '{"scripts":{"test":"node test.js"}}',
    'x/setup.cjs': 'console.log("setup")',
  }
  await expect(load(extra)).rejects.toThrow(/permission/)
  await expect(load(extra, true)).resolves.toHaveLength(1)
})

it('isolates unreadable hook configuration to its checkout procedure', async () => {
  const more = {
    'broken/SKILL.md': manifest.replace('name: x', 'name: broken'),
    'broken/package.json': '{',
  }
  await expect(load(more)).rejects.toThrow()
  const checkout = await discoverBundles({ ...files, ...more }, 'o/r', 'sha', 'checkout')
  expect(checkout.find((s) => s.name === 'broken')).toMatchObject({ blocked: true, files: {} })
  expect(checkout.find((s) => s.name === 'x')?.files['SKILL.md']).toBe(manifest)
})

it.each(['bad', manifest.replace('name: x', 'name: "bad name"'), manifest + '\0'])(
  'isolates an invalid checkout manifest and its files while refusing registration (%#)',
  async (bad) => {
    const tree = { ...files, 'x/Broken/SKILL.md': bad, 'x/Broken/guide.md': 'private' }
    await expect(load(tree, true)).rejects.toThrow()
    const checkout = await discoverBundles(tree, 'Org/App/.agents/skills', 'sha', 'checkout')
    expect(checkout).toHaveLength(2)
    expect(checkout.find((s) => s.blocked)).toMatchObject({
      id: 'checkout:org/app/.agents/skills/x/Broken/',
      name: 'Broken',
      files: {},
      invalid: true,
    })
    expect(checkout.find((s) => s.name === 'x')?.files).toEqual({
      'SKILL.md': manifest,
      'scripts/manual.sh': 'echo hello',
    })
  },
)

it('keeps misnamed checkout manifests out of parent skills without losing valid siblings', async () => {
  const tree = { ...files, 'x/child/skill.md': manifest }
  const checkout = await discoverBundles(tree, 'o/r', 'sha', 'checkout')
  expect(checkout.find((s) => s.name === 'child')).toMatchObject({ blocked: true, files: {} })
  expect(checkout.find((s) => s.name === 'x')?.files).not.toHaveProperty('child/skill.md')
})

it.each([
  ['100644 blob', 'my guide.md', '1'],
  ['100644 blob', 'my\nguide.md', '1'],
  ['120000 blob', 'link', '1'],
  ['120000 blob', 'SKILL.md', '1'],
  ['160000 commit', 'module', '-'],
])(
  'isolates an unsupported checkout entry (%s %s) before reading blobs',
  async (mode, file, size) => {
    const sha = 'a'.repeat(40)
    const bad = 'b'.repeat(40)
    const entry = '100644 blob ' + sha + '  ' + manifest.length + '\t.agents/skills/'
    const listing =
      [
        entry + 'good/SKILL.md',
        ...(file === 'SKILL.md' ? [] : [entry + 'broken/SKILL.md']),
        mode + ' ' + bad + '  ' + size + '\t.agents/skills/broken/' + file,
      ].join('\0') + '\0'
    const backend = new FakeBackend((cmd) => ({
      stdout: cmd.includes('ls-tree')
        ? listing
        : cmd.includes('rev-parse')
          ? sha
          : Buffer.from(manifest).toString('base64'),
    }))
    const checkout = await checkoutSkills(backend, '/repo', 'o/r')
    expect(backend.commands.some((c) => c.includes(bad))).toBe(false)
    expect(checkout.find((s) => s.name === 'broken')).toMatchObject({
      blocked: true,
      invalid: true,
      files: {},
    })
    expect(checkout.find((s) => s.name === 'x')?.files).toEqual({ 'SKILL.md': manifest })
  },
)

it('rejects an incomplete checkout listing instead of treating a partial path as a blocked file', async () => {
  const sha = 'a'.repeat(40)
  const backend = new FakeBackend((cmd) => ({
    stdout: cmd.includes('ls-tree')
      ? '100644 blob ' + sha + '  1\t.agents/skills/broken/my gui'
      : sha,
  }))
  await expect(checkoutSkills(backend, '/repo', 'o/r')).rejects.toThrow(/tree/)
})
