import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FakeBackend } from './fake-sandbox'
import { installClaude, installCodex } from './skill-install'
import { bundles, readSource } from './skill-source'

it('keeps authorized hooks separate from the role guard and loads them once per source', async () => {
  const backend = new FakeBackend(() => undefined)
  const skills = bundles(
    {
      'x/SKILL.md': '---\nname: x\ndescription: test\n---\nhello',
      'hooks/hooks.json': '{"hooks":{}}',
      'scripts/run.sh': 'echo ok',
    },
    'team',
    'abc',
    true,
  )
  const flags = await installClaude(backend, 'builder', skills)
  expect(flags).toContain('--plugin-dir /tmp/factory-plugin-factory-hooks-1')
  expect(backend.files.get('/tmp/factory-plugin-factory-hooks-1/scripts/run.sh')).toBe('echo ok')
  expect(backend.files.get('/tmp/factory-plugin-builder/hooks/hooks.json')).toContain('PreToolUse')
  expect(backend.files.has('/tmp/factory-plugin-builder/skills/builder/SKILL.md')).toBe(false)
})
it('never starts with stale files if cleanup failed', async () => {
  const backend = new FakeBackend(() => ({ exitCode: 1 }))
  await expect(installCodex(backend, [])).rejects.toThrow(/prepare/)
  await expect(installClaude(backend, 'builder', [])).rejects.toThrow(/prepare/)
})

it('replaces the actual skill directories and disables native Codex discovery without editing the checkout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skill-install-'))
  try {
    const cwd = join(root, 'repo')
    const native = join(cwd, '.agents/skills/x')
    mkdirSync(native, { recursive: true })
    const original = join(native, 'SKILL.md')
    writeFileSync(original, 'repository copy')
    const local = (s: string) => s.replaceAll('/tmp/factory-', root + '/factory-')
    const backend = new FakeBackend((command) => ({
      stdout: execFileSync('sh', ['-c', local(command)], {
        cwd,
        env: { HOME: root, PATH: process.env.PATH },
        encoding: 'utf8',
      }),
    }))
    backend.uploadFile = async (path, text) => {
      writeFileSync(local(path), text)
    }
    const files = { 'x/SKILL.md': '---\nname: x\ndescription: test\n---\nx' }
    const tree: Record<string, string> = {
      'plugin/x/SKILL.md': files['x/SKILL.md'],
      'plugin/x/scripts/check': '#!/bin/sh\necho check',
      'plugin/hooks/hooks.json': '{"hooks":{}}',
      'plugin/scripts/start': '#!/bin/sh\necho start',
    }
    const { skills } = await readSource(
      {
        commitOf: async () => 'sha',
        filePaths: async (_repo, _token, _ref, inspect) => {
          for (const [path, body] of Object.entries(tree)) {
            inspect?.(path, path.includes('/scripts/') ? '100755' : '100644', body.length)
          }
          return Object.keys(tree)
        },
        readFile: async (_repo, _token, path) => tree[path],
      },
      'token',
      { repository: 'a/b', ref: 'main', path: 'plugin', allowHooks: true },
    )
    const run = (file: string) => execFileSync(file, { encoding: 'utf8' }).trim()
    const codex = join(root, '.agents/skills/x/SKILL.md')
    const claude = join(root, 'factory-plugin-builder/skills/x/SKILL.md')
    const linked = join(cwd, '.codex/skills/linked')
    mkdirSync(linked, { recursive: true })
    const outside = join(root, 'external')
    mkdirSync(outside)
    writeFileSync(join(outside, 'SKILL.md'), files['x/SKILL.md'])
    symlinkSync(outside, join(linked, 'external'))
    symlinkSync(original, join(linked, 'SKILL.md'))
    symlinkSync('missing', join(native, 'broken'))
    symlinkSync(native, join(linked, 'alias'))
    symlinkSync(linked, join(linked, 'cycle'))
    symlinkSync(join(root, '.agents/skills'), join(linked, 'outside'))
    const prefix = await installCodex(backend, skills)
    const disabled = (await backend.execute(prefix + 'echo "$disabled"')).stdout
    expect(disabled).not.toContain(JSON.stringify(codex))
    expect(disabled).toContain(JSON.stringify(join(outside, 'SKILL.md')))
    expect(disabled).toContain(JSON.stringify(join(linked, 'SKILL.md')))
    expect(disabled).toContain(JSON.stringify(join(linked, 'alias/SKILL.md')))
    expect((await backend.execute(prefix + 'echo "$disabled"')).stdout).toContain(
      '{path=' + JSON.stringify(original) + ',enabled=false}',
    )
    expect(readFileSync(codex, 'utf8')).toBe(files['x/SKILL.md'])
    expect(run(join(root, '.agents/skills/x/scripts/check'))).toBe('check')
    expect(statSync(codex).mode & 0o100).toBe(0)
    await installCodex(backend, [])
    expect(existsSync(codex)).toBe(false)
    await installClaude(backend, 'builder', skills)
    expect(readFileSync(claude, 'utf8')).toBe(files['x/SKILL.md'])
    expect(run(join(root, 'factory-plugin-builder/skills/x/scripts/check'))).toBe('check')
    const hook = join(root, 'factory-plugin-factory-hooks-1/scripts/start')
    expect(run(hook)).toBe('start')
    await installClaude(backend, 'builder', [])
    expect(existsSync(hook)).toBe(false)
    expect(existsSync(claude)).toBe(false)
    expect(readFileSync(original, 'utf8')).toBe('repository copy')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['.agents/skills', '.codex/skills'])(
  'disables nested manifests under a linked root and every linked collection in %s',
  async (root) => {
    const base = mkdtempSync(join(tmpdir(), 'skill-links-'))
    try {
      const cwd = join(base, 'repo')
      const external = join(base, 'external')
      const nested = 'group/x/SKILL.md'
      mkdirSync(join(external, 'group/x'), { recursive: true })
      writeFileSync(join(external, nested), 'repository copy')
      const skills = join(cwd, root)
      mkdirSync(skills, { recursive: true })
      const backend = new FakeBackend(() => undefined)
      const setup = await installCodex(backend, [])
      const check = (...paths: string[]) => {
        const output = execFileSync('sh', ['-c', setup + 'echo "$disabled"'], {
          cwd,
          env: { HOME: base, PATH: process.env.PATH },
          encoding: 'utf8',
        })
        for (const path of [external, ...paths]) {
          expect(output).toContain(
            '{path=' + JSON.stringify(join(path, nested)) + ',enabled=false}',
          )
        }
      }
      const aliases = ['first', 'second'].map((name) => join(skills, name))
      for (const alias of aliases) symlinkSync(external, alias)
      check(...aliases)
      rmSync(skills, { recursive: true })
      symlinkSync(external, skills)
      check(skills)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  },
)

it('stops before Codex when the linked tree cannot be fully scanned', async () => {
  const base = mkdtempSync(join(tmpdir(), 'skill-limit-'))
  try {
    const root = join(base, '.agents/skills')
    mkdirSync(root, { recursive: true })
    // A small number of directories can expose more than 10,000 paths through aliases.
    let dir = root
    for (let level = 0; level < 4; level++) {
      const next = join(base, String(level))
      mkdirSync(next)
      for (let i = 0; i < 10; i++) symlinkSync(next, join(dir, String(i)))
      dir = next
    }
    const setup = await installCodex(new FakeBackend(() => undefined), [])
    expect(() =>
      execFileSync('sh', ['-c', setup + 'touch launched'], {
        cwd: base,
        env: { HOME: join(base, 'home'), PATH: process.env.PATH },
        stdio: 'pipe',
      }),
    ).toThrow(/Cannot isolate checkout skills/)
    expect(existsSync(join(base, 'launched'))).toBe(false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
