import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FakeBackend } from './fake-sandbox'
import { installSkills } from './skill-install'
import { factorySkills } from './skill-catalog'

it('replaces earlier skills without modifying native checkout files, sessions or login', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-install-'))
  try {
    const cwd = join(dir, 'repo')
    const local = join(cwd, '.agents/skills/x')
    mkdirSync(local, { recursive: true })
    writeFileSync(join(local, 'SKILL.md'), 'original')
    mkdirSync(join(dir, '.codex/sessions'), { recursive: true })
    writeFileSync(join(dir, '.codex/auth.json'), 'login')
    const mapped = (value: string) => value.replaceAll('/tmp/factory-', dir + '/factory-')
    const backend = new FakeBackend((command) => ({
      stdout: execFileSync('sh', ['-c', mapped(command)], {
        env: { ...process.env, HOME: dir },
        encoding: 'utf8',
      }),
    }))
    backend.uploadFile = async (path, content) => {
      writeFileSync(mapped(path), content)
    }
    const skills = factorySkills().slice(0, 1)
    const flags = await installSkills(backend, 'codex', 'builder', skills, cwd)
    expect(flags).toContain(join(local, 'SKILL.md'))
    expect(flags).toContain('enabled=false')
    const installed = join(dir, '.agents/skills/builder/SKILL.md')
    expect(readFileSync(installed, 'utf8')).toContain('name: builder')
    await installSkills(backend, 'codex', 'reviewer', [], cwd)
    expect(existsSync(installed)).toBe(false)
    await installSkills(backend, 'claude-code', 'builder', skills, cwd)
    await installSkills(backend, 'claude-code', 'builder', [], cwd)
    expect(existsSync(join(dir, 'factory-plugin-builder/skills/builder/SKILL.md'))).toBe(false)
    expect(readFileSync(join(local, 'SKILL.md'), 'utf8')).toBe('original')
    expect(readFileSync(join(dir, '.codex/auth.json'), 'utf8')).toBe('login')
    expect(existsSync(join(dir, '.codex/sessions'))).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
