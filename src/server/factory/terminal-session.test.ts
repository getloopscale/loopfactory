import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  closed: [] as { id: number; reason: string; error?: string }[],
  saved: [] as unknown[],
  reserve: { kind: 'reserved', id: 5 } as
    { kind: 'reserved'; id: number } | { kind: 'refused'; reason: string },
  stored: { harness: 'claude-code', sessionId: '019a0000-0000-7000-8000-000000000001' } as
    { harness: string; sessionId: string } | undefined,
  cloneFails: false,
  saveFails: false,
  beats: 0,
  gate: undefined as Promise<void> | undefined,
  feeds: 0,
  /** The rules the agent's own egress adds to the spec, as a conversation's does. */
  agentEgress: [] as { domain: string; headers?: Record<string, string> }[],
}))

vi.mock('./task-writer', () => ({
  reserveTerminal: async () => state.reserve,
  beatTerminal: async () => {
    state.beats += 1
  },
  closeTerminalRow: async (_db: unknown, id: number, ended: { reason: string; error?: string }) => {
    state.closed.push({ id, ...ended })
  },
}))
vi.mock('./agent-session', () => ({
  storedSession: async () => state.stored,
  restoreSession: async () => state.stored?.sessionId,
  saveSession: async (_db: unknown, _backend: unknown, _h: unknown, key: unknown) => {
    if (state.saveFails) throw new Error('tar failed')
    state.saved.push(key)
    return 'stored'
  },
}))
vi.mock('./repo-config', () => ({
  loadRepoConfig: async () => ({ egress: [], runLimitMs: undefined }),
  labelsWithRepoChoice: (labels: string[]) => labels,
}))
vi.mock('./clone', () => ({
  cloneRepository: async () => {
    if (state.cloneFails) throw new Error('clone failed')
    return { repoDir: '/work/repo' }
  },
}))
vi.mock('./conversation', () => ({
  // The spec carries the GitHub credential for the clone, as a conversation's does.
  sandboxSpecFor: async () => ({
    timeoutMs: 1,
    egress: [
      { domain: 'github.com', headers: { authorization: 'Basic dGVybWluYWw=' } },
      ...state.agentEgress,
    ],
  }),
}))
vi.mock('./sandbox-slot', () => ({
  untilSlotFree: async () => {
    await state.gate
    return {}
  },
  whenSlotFree: async (create: () => unknown) => create(),
}))
vi.mock('../knowledge/feed', () => ({
  KnowledgeFeed: {
    open: async () => {
      state.feeds += 1
      return { dir: '/tmp/knowledge', attachTo: (sandbox: unknown) => sandbox }
    },
  },
}))

import { attachesGithubCredential } from './credential-renewal'
import { FakeSandbox, type FakeTerminal, type TerminalFakeBackend } from './fake-sandbox'
import { claudeCodeHarness } from './harness-claude'
import type { RunTaskDeps } from './run-types'
import {
  openTerminalSession,
  TERMINAL_IDLE_MS,
  TERMINAL_TOTAL_MS,
  TerminalRefused,
} from './terminal-session'

function build(options: { terminal?: boolean } = { terminal: true }) {
  const sandbox = new FakeSandbox(() => ({}), { terminal: options.terminal ?? true })
  const db = {
    select: () => ({
      from: () => ({
        where: async () => [{ id: 3, repository: 'o/r', issueNumber: 9 }],
      }),
    }),
  }
  const deps = {
    db,
    sandbox,
    github: { installationToken: async () => ({ token: 't' }) },
    fetchIssue: async () => ({ labels: [] }),
    githubApi: { branchHead: async () => 'abc' },
    harness: claudeCodeHarness({ kind: 'api-key', secret: 'k' }),
  } as unknown as RunTaskDeps
  return { deps, sandbox }
}

const input = (send: (d: string) => void = () => {}) => ({
  taskId: 3,
  role: 'builder' as const,
  cols: 80,
  rows: 24,
  send,
})

beforeEach(() => {
  vi.useFakeTimers()
  state.closed = []
  state.saved = []
  state.reserve = { kind: 'reserved', id: 5 }
  state.stored = { harness: 'claude-code', sessionId: '019a0000-0000-7000-8000-000000000001' }
  state.cloneFails = false
  state.saveFails = false
  state.beats = 0
  state.gate = undefined
  state.feeds = 0
  state.agentEgress = []
})
afterEach(() => vi.useRealTimers())

describe('openTerminalSession', () => {
  it('starts the harness CLI on the session, in the checkout, and relays its bytes', async () => {
    const { deps, sandbox } = build()
    const seen: string[] = []
    const handle = await openTerminalSession(
      deps,
      input((d) => seen.push(d)),
    )
    const backend = sandbox.backend as TerminalFakeBackend
    const [term] = backend.terminals
    expect(term?.command).toContain('--resume 019a0000-0000-7000-8000-000000000001')
    expect(term?.options).toEqual({ cols: 80, rows: 24, cwd: '/work/repo' })
    handle.write('echo hi\n')
    expect(seen).toEqual(['echo hi\n'])
    await handle.resize(100, 30)
    expect(term?.sizes.at(-1)).toEqual({ cols: 100, rows: 30 })
    await handle.close()
  })

  it("relays the CLI's first screen, printed before the session listens (#1155)", async () => {
    const { deps, sandbox } = build()
    const backend = sandbox.backend as TerminalFakeBackend
    const open = backend.openTerminal
    backend.openTerminal = async (command, options) => {
      const terminal = await open(command, options)
      ;(terminal as FakeTerminal).print('Welcome')
      return terminal
    }
    const seen: string[] = []
    const handle = await openTerminalSession(
      deps,
      input((d) => seen.push(d)),
    )
    expect(seen).toEqual(['Welcome'])
    await handle.close()
  })

  it('opens the terminal and takes keystrokes with no GitHub credential on the firewall', async () => {
    const { deps, sandbox } = build()
    const backend = sandbox.backend as TerminalFakeBackend
    const atOpen: boolean[] = []
    const open = backend.openTerminal
    backend.openTerminal = async (command, options) => {
      atOpen.push(attachesGithubCredential(sandbox.inForce))
      return open(command, options)
    }

    const handle = await openTerminalSession(deps, input())

    // The sandbox started with it for the clone, and lost it before the CLI started.
    expect(attachesGithubCredential(sandbox.specs[0]!.egress)).toBe(true)
    expect(atOpen).toEqual([false])
    handle.write('git push origin HEAD\n')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(attachesGithubCredential(sandbox.inForce)).toBe(false)
    expect(sandbox.egressUpdates.every((rules) => !attachesGithubCredential(rules))).toBe(true)
    await handle.close()
    expect(attachesGithubCredential(sandbox.inForce)).toBe(false)
  })

  it("lets Claude's CLI reach platform.claude.com, unsigned, beside the API, at its start (#1120)", async () => {
    const { deps, sandbox } = build()
    const backend = sandbox.backend as TerminalFakeBackend
    const atOpen: (typeof sandbox.inForce)[] = []
    const open = backend.openTerminal
    backend.openTerminal = async (command, options) => {
      atOpen.push(sandbox.inForce)
      return open(command, options)
    }

    const handle = await openTerminalSession(deps, input())

    expect(sandbox.specs[0]!.egress).toContainEqual({ domain: 'platform.claude.com' })
    const rules = atOpen[0]!
    expect(rules.find((rule) => rule.domain === 'platform.claude.com')).toEqual({
      domain: 'platform.claude.com',
    })
    expect(attachesGithubCredential(rules)).toBe(false)
    await handle.close()
  })

  it("puts no trust key on the terminal's firewall: the interactive CLI has no guard to use it (#1957)", async () => {
    const key = 'loopscale_live_' + 't3rm1nalk3y0123456789'
    vi.stubEnv('FACTORY_TRUST_BASE_URL', 'https://app.getloopscale.com/v1/trust')
    vi.stubEnv('FACTORY_TRUST_TOKEN', 'loopscale_live_' + 'm41nk3y0123456789')
    vi.stubEnv('FACTORY_TRUST_GUARD_TOKEN', key)
    try {
      state.agentEgress = [
        { domain: 'api.anthropic.com', headers: { 'x-api-key': 'k' } },
        { domain: 'app.getloopscale.com', headers: { authorization: `Bearer ${key}` } },
      ]
      const { deps, sandbox } = build()
      const handle = await openTerminalSession(deps, input())
      const egress = sandbox.specs[0]!.egress
      expect(egress.map((rule) => rule.domain)).toContain('api.anthropic.com')
      expect(egress.map((rule) => rule.domain)).not.toContain('app.getloopscale.com')
      expect(JSON.stringify([egress, ...sandbox.egressUpdates])).not.toContain(key)
      await handle.close()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('adds no host for a harness whose CLI asks for none', async () => {
    const { deps, sandbox } = build()
    const plain = claudeCodeHarness({ kind: 'api-key', secret: 'k' })
    delete plain.interactiveEgress
    ;(deps as { harness: unknown }).harness = plain

    const handle = await openTerminalSession(deps, input())

    expect(sandbox.specs[0]!.egress.map((rule) => rule.domain)).toEqual(['github.com'])
    await handle.close()
  })

  it('on a closed socket saves the session, stops the sandbox and closes the row once', async () => {
    const { deps, sandbox } = build()
    const handle = await openTerminalSession(deps, input())
    await handle.close()
    await handle.close()
    expect(state.saved).toEqual([
      { taskId: 3, role: 'builder', sessionId: '019a0000-0000-7000-8000-000000000001' },
    ])
    expect(sandbox.stopped).toBe(1)
    expect(state.closed).toEqual([{ id: 5, reason: 'closed' }])
    expect(await handle.ended).toBe('closed')
  })

  it('ends after the idle limit without a keystroke, and a keystroke starts it over', async () => {
    const { deps, sandbox } = build()
    const handle = await openTerminalSession(deps, input())
    await vi.advanceTimersByTimeAsync(TERMINAL_IDLE_MS - 1000)
    handle.write('x')
    await vi.advanceTimersByTimeAsync(TERMINAL_IDLE_MS - 1000)
    expect(state.closed).toEqual([])
    await vi.advanceTimersByTimeAsync(2000)
    expect(state.closed).toEqual([{ id: 5, reason: 'idle' }])
    expect(sandbox.stopped).toBe(1)
    expect(state.saved).toHaveLength(1)
  })

  it('ends after two hours in total, however busy', async () => {
    const { deps } = build()
    const handle = await openTerminalSession(deps, input())
    for (let at = 0; at < TERMINAL_TOTAL_MS; at += 10 * 60_000) {
      handle.write('x')
      await vi.advanceTimersByTimeAsync(10 * 60_000)
    }
    expect(state.closed).toEqual([{ id: 5, reason: 'limit' }])
  })

  it('ends when the CLI exits by itself', async () => {
    const { deps, sandbox } = build()
    const handle = await openTerminalSession(deps, input())
    ;(sandbox.backend as TerminalFakeBackend).terminals[0]?.exit()
    expect(await handle.ended).toBe('exited')
    expect(sandbox.stopped).toBe(1)
  })

  it('records a session that was not kept and still stops the sandbox', async () => {
    state.saveFails = true
    const { deps, sandbox } = build()
    const handle = await openTerminalSession(deps, input())
    await handle.close()
    expect(sandbox.stopped).toBe(1)
    expect(state.closed[0]).toMatchObject({
      reason: 'closed',
      error: expect.stringContaining('tar failed'),
    })
  })

  it('closes the row with the error and leaves no sandbox up when the start fails', async () => {
    state.cloneFails = true
    const { deps, sandbox } = build()
    await expect(openTerminalSession(deps, input())).rejects.toThrow('clone failed')
    expect(state.closed).toEqual([{ id: 5, reason: 'failed', error: 'clone failed' }])
    expect(sandbox.stopped).toBe(1)
    expect(sandbox.up.size).toBe(0)
  })

  it('renews the row while the sandbox is still starting, and stops renewing once it ended', async () => {
    let open!: () => void
    state.gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const { deps } = build()
    const opening = openTerminalSession(deps, { ...input(), limits: { beatMs: 1000 } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.beats).toBe(5)
    open()
    const handle = await opening
    await handle.close()
    const after = state.beats
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.beats).toBe(after)
  })

  it('stops renewing the row when the start fails', async () => {
    state.cloneFails = true
    const { deps } = build()
    await expect(
      openTerminalSession(deps, { ...input(), limits: { beatMs: 1000 } }),
    ).rejects.toThrow('clone failed')
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.beats).toBe(0)
  })

  it('refuses a sandbox that cannot open a terminal, with no sandbox left up', async () => {
    const { deps, sandbox } = build({ terminal: false })
    await expect(openTerminalSession(deps, input())).rejects.toThrow(/cannot open a terminal/)
    expect(state.closed[0]).toMatchObject({ reason: 'failed' })
    expect(sandbox.up.size).toBe(0)
  })

  it('refuses with the reason when the task has a writer, before any sandbox starts', async () => {
    state.reserve = { kind: 'refused', reason: 'a terminal of this task is already open' }
    const { deps, sandbox } = build()
    await expect(openTerminalSession(deps, input())).rejects.toBeInstanceOf(TerminalRefused)
    expect(sandbox.specs).toHaveLength(0)
  })

  it('refuses a task that kept no session, and a session of another engine', async () => {
    state.stored = undefined
    await expect(openTerminalSession(build().deps, input())).rejects.toThrow(/kept no session/)
    state.stored = { harness: 'codex', sessionId: 'x' }
    await expect(openTerminalSession(build().deps, input())).rejects.toThrow(/codex's/)
  })

  describe("on a stranger's issue (#933)", () => {
    const open = async (
      authorAssociation: string,
      isPrivate: () => Promise<boolean | undefined>,
    ) => {
      const { deps, sandbox } = build()
      deps.fetchIssue = async () => ({ labels: [], authorAssociation }) as never
      deps.fetchRepositoryPrivate = isPrivate
      const handle = await openTerminalSession(deps, input())
      await handle.close()
      return sandbox
    }

    it('opens no feed on a public repository, and still stops the sandbox', async () => {
      const sandbox = await open('NONE', async () => false)
      expect(state.feeds).toBe(0)
      expect(sandbox.stopped).toBe(1)
    })

    it('takes a visibility it could not read as public', async () => {
      await open('CONTRIBUTOR', async () => {
        throw new Error('down')
      })
      await open('NONE', async () => undefined)
      expect(state.feeds).toBe(0)
    })

    it('opens the feed on a private repository, and for an author who can write', async () => {
      await open('NONE', async () => true)
      expect(state.feeds).toBe(1)
      await open('OWNER', async () => false)
      expect(state.feeds).toBe(2)
      // A reader that does not say who the author is (Linear) is not GitHub's, and keeps the feed.
      await openTerminalSession(build().deps, input()).then((h) => h.close())
      expect(state.feeds).toBe(3)
    })
  })
})
