import { createServer } from 'node:http'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CLAUDE_CODE_VERSION } from './harness-claude'
import { CODEX_VERSION, codexHarness } from './harness-codex'
import { discoverBundles, INVALID_CHECKOUT_FILE } from './skill-source'
import { FakeBackend } from './fake-sandbox'
import { installSkills } from './skill-install'
import { factorySkills, selectedSkills } from './skill-catalog'

it('replaces earlier skills without modifying native checkout files, sessions or login', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-install-'))
  try {
    const inherited = join(dir, 'developer-home')
    mkdirSync(inherited)
    const existing = join(inherited, 'factory-skills.config.toml')
    writeFileSync(existing, 'original')
    vi.stubEnv('CODEX_HOME', inherited)
    const cwd = join(dir, 'repo')
    const local = join(cwd, '.agents/skills/x')
    mkdirSync(local, { recursive: true })
    writeFileSync(join(local, 'SKILL.md'), 'original')
    symlinkSync('.', join(local, 'loop'))
    symlinkSync('missing', join(local, 'dangling'))
    mkdirSync(join(dir, '.codex/sessions'), { recursive: true })
    writeFileSync(join(dir, '.codex/auth.json'), 'login')
    const mapped = (value: string) => value.replaceAll('/tmp/factory-', dir + '/factory-')
    const backend = new FakeBackend((command) => ({
      stdout: execFileSync('sh', ['-c', mapped(command)], {
        cwd,
        env: { PATH: process.env.PATH, HOME: dir, CODEX_HOME: join(dir, '.codex') },
        encoding: 'utf8',
      }),
    }))
    backend.uploadFile = async (path, content) => {
      writeFileSync(mapped(path), content)
    }
    // Two links per level give 4,096 spellings of a single manifest.
    let next = join(dir, 'leaf')
    mkdirSync(next)
    writeFileSync(join(next, 'SKILL.md'), 'leaf')
    for (let i = 0; i < 12; i++) {
      const level = join(dir, 'level-' + i)
      mkdirSync(level)
      for (const alias of ['a', 'b']) symlinkSync(next, join(level, alias))
      next = level
    }
    symlinkSync(next, join(cwd, '.agents/skills/graph'))
    const skills = factorySkills().slice(0, 1)
    const flags = await installSkills(backend, 'codex', 'builder', skills, cwd)
    expect(Buffer.byteLength(flags)).toBeLessThan(4096)
    expect(flags).toContain(join(local, 'SKILL.md'))
    expect(flags).toContain('enabled=false')
    expect(flags.split(join(dir, 'leaf/SKILL.md'))).toHaveLength(2)
    for (let i = 0; i < 600; i++) {
      const folder = join(local, 'a'.repeat(170) + i)
      mkdirSync(folder)
      writeFileSync(join(folder, 'SKILL.md'), 'other')
    }
    const large = await installSkills(backend, 'codex', 'builder', skills, cwd)
    expect(Buffer.byteLength(large)).toBeLessThan(4096)
    expect(large).toContain('--profile factory-skills')
    expect(readFileSync(existing, 'utf8')).toBe('original')
    const profile = readFileSync(join(dir, '.codex/factory-skills.config.toml'), 'utf8')
    expect(profile.match(/enabled=false/g)).toHaveLength(602)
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
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['claude-code', 'codex'] as const)(
  'keeps disabled descendants out of an enabled parent on %s',
  async (engine) => {
    const manifest = (name: string) =>
      '---\nname: ' + name + '\ndescription: Do something\n---\nInstructions'
    const bundles = await discoverBundles(
      {
        'SKILL.md': manifest('parent'),
        'guide.md': 'parent guide',
        'child/SKILL.md': manifest('child'),
        'child/scripts/run.sh': 'private',
        'child/nested/SKILL.md': manifest('nested'),
      },
      'o/r',
      'sha',
      'registered',
    )
    const parent = bundles.find((s) => s.name === 'parent')!
    const backend = new FakeBackend(() => ({}))
    await installSkills(backend, engine, 'builder', [parent], '/repo')
    expect([...backend.files.keys()].some((path) => path.endsWith('/parent/guide.md'))).toBe(true)
    expect([...backend.files.keys()].filter((path) => path.includes('/child/'))).toEqual([])
    expect(bundles.find((s) => s.name === 'child')?.files).toEqual({
      'SKILL.md': manifest('child'),
      'scripts/run.sh': 'private',
    })
  },
)

// Run with FACTORY_SKILL_CLI_TESTS=1 and both pinned binaries on PATH. All completions are local.
it.runIf(process.env.FACTORY_SKILL_CLI_TESTS === '1').each(['claude-code', 'codex'] as const)(
  'checks actual %s discovery on a fresh pass, a restricted resume and an external review',
  async (engine) => {
    const claude = engine === 'claude-code'
    const executable = claude ? 'claude' : 'codex'
    const dir = mkdtempSync(join(tmpdir(), 'discovery-'))
    const cwd = join(dir, 'repo')
    const requests: string[] = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      if (req.url?.includes('/responses')) requests.push(Buffer.concat(chunks).toString())
      const message = {
        id: 'msg_1',
        role: 'assistant',
        type: 'message',
        content: [],
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 10, output_tokens: 1 },
      }
      const events = claude
        ? [
            { type: 'message_start', message },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: message.usage },
            { type: 'message_stop' },
          ]
        : [
            { type: 'response.created', response: { id: 'resp_1' } },
            {
              type: 'response.output_item.done',
              output_index: 0,
              item: { ...message, content: [{ type: 'output_text', text: 'OK' }] },
            },
            {
              type: 'response.completed',
              response: { id: 'resp_1', status: 'completed', output: [] },
            },
          ]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        events
          .map((event) => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
          .join(''),
      )
    })
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port
      const env = {
        PATH: process.env.PATH,
        HOME: dir,
        CODEX_HOME: join(dir, '.codex'),
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: 'local',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      }
      mkdirSync(join(dir, '.codex'))
      mkdirSync(join(cwd, '.git'), { recursive: true })
      expect(execFileSync(executable, ['--version'], { cwd, env, encoding: 'utf8' })).toContain(
        claude ? CLAUDE_CODE_VERSION : CODEX_VERSION,
      )
      const mapped = (s: string) => s.replaceAll('/tmp/factory-', dir + '/factory-')
      const backend = new FakeBackend((command) => ({
        stdout: execFileSync('sh', ['-c', mapped(command)], { env, cwd, encoding: 'utf8' }),
      }))
      backend.uploadFile = async (path, content) => {
        writeFileSync(mapped(path), content)
      }
      const manifest = (name: string) =>
        '---\nname: ' + name + '\ndescription: Procedure ' + name + '\n---\nDo the work'
      for (const root of ['.claude', '.codex', '.agents']) {
        for (const [base, name] of [
          [cwd, 'disablednative'],
          [dir, 'staleresidual'],
        ]) {
          const folder = join(base, root, 'skills', name)
          mkdirSync(folder, { recursive: true })
          writeFileSync(join(folder, 'SKILL.md'), manifest(name))
        }
      }
      const broken = join(cwd, claude ? '.claude' : '.agents', 'skills/broken')
      mkdirSync(broken)
      writeFileSync(join(broken, 'SKILL.md'), manifest('broken'))
      symlinkSync('.', join(broken, 'loop'))
      mkdirSync(join(dir, 'linked'))
      writeFileSync(join(dir, 'linked/SKILL.md'), manifest('linkedprobe'))
      symlinkSync(join(dir, 'linked'), join(cwd, '.agents/skills/linkedprobe'))
      symlinkSync(join(dir, 'linked'), join(cwd, '.agents/skills/secondalias'))
      const [allowed] = await discoverBundles(
        { 'SKILL.md': manifest('allowedprobe') },
        'a/b',
        'sha',
        'registered',
      )
      const checkout = await discoverBundles(
        {
          'disablednative/SKILL.md': manifest('disablednative'),
          'broken/SKILL.md': manifest('broken'),
          'broken/loop': INVALID_CHECKOUT_FILE,
        },
        'o/app/.agents/skills',
        'sha',
        'checkout',
      )
      if (!claude) {
        // Force file-backed settings on both exec and exec resume.
        for (let i = 0; i < 150; i++) {
          const folder = join(broken, 'a'.repeat(150) + i)
          mkdirSync(folder)
          writeFileSync(join(folder, 'SKILL.md'), 'invalid')
        }
        writeFileSync(
          join(dir, '.codex/config.toml'),
          'model_provider="stub"\n[model_providers.stub]\nname="Local"\nbase_url="' +
            url +
            '/v1"\nwire_api="responses"\n',
        )
      }
      const reviewDir = join(dir, 'review')
      mkdirSync(reviewDir)
      const pass = async (role: 'builder' | 'reviewer', resume?: string, control = false) => {
        const skills = selectedSkills(
          {
            sources: [
              {
                repository: 'a/b',
                path: '',
                ref: 'main',
                commit: 'sha',
                allowHooks: false,
                bundles: [allowed],
              },
            ],
            choices: [
              {
                id: checkout.find((s) => s.name === 'disablednative')!.id,
                repository: 'O/App',
                role: 'builder',
                enabled: false,
              },
              { id: allowed.id, repository: null, role: 'builder', enabled: true },
              ...(resume ? [{ id: allowed.id, repository: 'O/App', role, enabled: false }] : []),
            ],
          },
          checkout,
          'o/app',
          role,
          role === 'builder',
        )
        const external = claude && role === 'reviewer'
        const workDir = external ? reviewDir : cwd
        let stdout = ''
        if (!claude && !control) {
          const harness = codexHarness({ kind: 'api-key', secret: 'local' })
          const execute = backend.execute.bind(backend)
          backend.execute = async (cmd) => {
            if (!cmd.includes('$HOME/.local/bin/codex exec')) return execute(cmd)
            const command = mapped(cmd).replace('$HOME/.local/bin/codex', 'codex')
            expect(Buffer.byteLength(command)).toBeLessThan(4096)
            const result = await promisify(execFile)('sh', ['-c', command], {
              env,
              cwd,
              timeout: 20000,
            })
            stdout = result.stdout
            return { ...result, timedOut: false, exitCode: 0 }
          }
          const input = { role, skills, cwd, prompt: 'hello', timeoutMs: 20000 }
          if (resume) await harness.resume!(backend, resume, input)
          else await harness.run(backend, input)
          backend.execute = execute
        } else {
          const flags = control
            ? ''
            : mapped(await installSkills(backend, engine, role, skills, workDir))
          const command = claude
            ? 'claude -p --verbose --output-format stream-json ' +
              (external
                ? '--tools Read,Grep,Glob --allowedTools Read,Grep,Glob --permission-mode dontAsk --add-dir ' +
                  cwd
                : '--dangerously-skip-permissions') +
              (resume ? ' --resume ' + resume : '')
            : 'codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox'
          const result = await promisify(execFile)(
            'sh',
            ['-c', command + flags + ' -- hello </dev/null'],
            { env, cwd: workDir, timeout: 20000 },
          )
          stdout = result.stdout
        }
        const events = stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        const init = events.find((e) =>
          claude ? e.subtype === 'init' : e.type === 'thread.started',
        )
        // Codex keeps earlier turns in history and sends a fresh skills_instructions block on resume.
        const discovered = claude
          ? JSON.stringify(init.skills)
          : requests
              .at(-1)!
              .match(/<skills_instructions>.*?<\/skills_instructions>/g)
              ?.at(-1)
        if (control) {
          expect(discovered).toContain('broken')
          if (!claude) expect(discovered).toContain('linkedprobe')
          expect(discovered).toContain('disablednative')
          expect(discovered).toContain('staleresidual')
          return ''
        }
        expect(discovered).toContain(
          claude ? 'factory-' + role + ':' + role : '/' + role + '/SKILL.md',
        )
        expect(discovered).not.toMatch(/disablednative|staleresidual|broken|linkedprobe|blocked\d+/)
        expect(discovered?.includes('allowedprobe')).toBe(!resume && role === 'builder')
        if (!claude && !resume && role === 'builder') {
          const root = join(dir, 'factory-codex/skills')
          expect(discovered).toContain('`r0` = `' + root + '`')
          expect(discovered).toContain('r0/allowedprobe/SKILL.md')
          expect(readFileSync(join(root, 'allowedprobe/SKILL.md'), 'utf8')).toBe(
            manifest('allowedprobe'),
          )
        }
        if (resume)
          expect(
            existsSync(
              join(
                dir,
                claude ? 'factory-plugin-builder' : 'factory-codex',
                'skills/allowedprobe/SKILL.md',
              ),
            ),
          ).toBe(false)
        const id = String(claude ? init.session_id : init.thread_id)
        expect(id).toMatch(/^[a-f0-9-]{36}$/)
        return id
      }
      await pass('builder', undefined, true)
      const session = await pass('builder')
      await pass('builder', session)
      await pass('reviewer')
    } finally {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  90000,
)

it.each(['claude-code', 'codex'] as const)(
  'bounds directory creation commands across sources on %s',
  async (engine) => {
    const backend = new FakeBackend(() => ({}))
    const skills = ['first', 'second', 'third'].map((name) => ({
      ...factorySkills()[0],
      name,
      files: Object.fromEntries(
        Array.from({ length: 240 }, (_, i) => ['x'.repeat(230) + i + '/guide.md', 'text']),
      ),
    }))
    await installSkills(backend, engine, 'builder', skills, '/repo')
    expect(Math.max(...backend.commands.map((cmd) => Buffer.byteLength(cmd)))).toBeLessThan(65536)
    expect(backend.files.size).toBeGreaterThanOrEqual(720)
  },
)
