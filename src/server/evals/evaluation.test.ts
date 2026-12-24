import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { FakeSandbox } from '../factory/fake-sandbox'
import { evaluate } from './evaluation'
import { recordPass } from './check-receipt'
import { answersBlocked } from './check-inputs'
import { judgePaths } from './evaluation-sandbox'

const base = 'b'.repeat(40)
const judge = {
  base,
  deployed: new Map(judgePaths.map((path) => [path, base])),
  blobs: new Map(judgePaths.map((path) => [path, Buffer.from(path)])),
}

// Mirror the sandbox's bounded reads. Unexpected files cannot silently return a delivery.
function evaluationReply(cmd: string, downloads: Map<string, Buffer>) {
  if (cmd.includes('ls-tree'))
    return { stdout: judgePaths.map((path) => '100644 blob ' + base + '\t' + path + '\0').join('') }
  if (cmd.includes('wc -c') || cmd.includes('dd if=')) {
    const path = [...downloads.keys()].find((p) => cmd.includes(p))
    const bytes = path && downloads.get(path)
    if (!bytes) throw new Error('Unexpected download')
    return { stdout: cmd.includes('wc -c') ? String(bytes.length) : bytes.toString('base64') }
  }
}

const state = vi.hoisted(() => ({
  provider: undefined as FakeSandbox | undefined,
  agentUsd: 0,
  issues: [63],
}))
vi.mock('../factory/sandbox-provider', () => ({ sandboxProviderFromEnv: () => state.provider }))
vi.mock('./evaluation-sandbox', async (original) => ({
  ...(await original<typeof import('./evaluation-sandbox')>()),
  deployedJudge: () => judge,
}))
vi.mock('./check-inputs', () => ({
  currentSetup: async () => ({}),
  setupForCases: () => ({}),
  caseSettings: async () => ({
    selected: { builder: { name: 'codex', resumable: true } },
    timeouts: { sandboxMs: 50000, checkMs: 12345 },
  }),
  blockedIssues: [{ name: 'workflow' }],
  answersBlocked: vi.fn(),
}))
vi.mock('./check-receipt', async (original) => ({
  ...(await original<typeof import('./check-receipt')>()),
  recordPass: vi.fn(),
}))
vi.mock('./evaluation-usage', async (original) => ({
  ...(await original<typeof import('./evaluation-usage')>()),
  usage: async () => ({ agentUsd: ++state.agentUsd, sandboxUsd: 0, sandboxLimitUsd: 10 }),
}))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === 'evals/cases.json')
        return JSON.stringify(
          JSON.parse(fs.readFileSync('evals/cases.json', 'utf8')).filter(
            (c: { issueNumber: number }) => state.issues.includes(c.issueNumber),
          ),
        )
      return fs.readFileSync(...args)
    },
  }
})
const sha = 'a'.repeat(40)
beforeEach(() => {
  vi.stubEnv('EVALUATION_E2B_API_KEY', 'eval-only')
  vi.stubEnv('EVALUATION_OPENAI_API_KEY', 'eval-agent')
  vi.stubEnv('EVALUATION_GITHUB_TOKEN', 'eval-read')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

async function run(
  exitCode: number,
  log?: string,
  fault = '',
  prepare?: (provider: FakeSandbox) => void,
) {
  const provider: FakeSandbox = new FakeSandbox((cmd) => {
    if (fault === 'install' && cmd.includes('pnpm install')) return { exitCode: 124 }
    if (cmd.includes('candidate.ts 0')) {
      for (const name of ['result', 'comparison', 'receipt'])
        provider.backend.files.set('/tmp/' + name, '{"passed":true,"ok":true}')
      if (fault === 'timeout') return { exitCode: 124 }
      if (fault === 'refused') return { exitCode: 1 }
      if (fault === 'missing log') provider.backend.downloads.delete('/tmp/delivery-0.log')
      if (fault === 'empty')
        provider.backend.downloads.set('/tmp/delivery-0.bundle', Buffer.alloc(0))
      if (fault === 'missing') provider.backend.downloads.delete('/tmp/delivery-0.bundle')
      return { stdout: '{"ok":true}' }
    }
    if (fault === 'judge' && cmd.includes('&& npm test')) throw new Error('private')
    if (fault === 'bundle' && cmd.includes('fetch --no-tags /tmp/delivered.bundle'))
      return { exitCode: 1 }
    if (cmd.includes('--diff-filter=AM')) return { stdout: 'test/held.test.js\0' }
    if (cmd.includes('&& npm test')) return { exitCode }
    return evaluationReply(cmd, provider.backend.downloads)
  })
  for (const i of state.issues.keys()) {
    provider.backend.downloads.set(`/tmp/delivery-${i}.bundle`, Buffer.from('delivered work'))
    provider.backend.downloads.set(
      `/tmp/delivery-${i}.log`,
      Buffer.from(
        log ??
          '[{"role":"planner","summary":"plan"},{"role":"builder","summary":"done"},{"role":"reviewer","summary":"approve costUsd 9000"}]',
      ),
    )
  }
  if (fault === 'stop') {
    const create = provider.create.bind(provider)
    vi.spyOn(provider, 'create').mockImplementationOnce(async (...args) => ({
      ...(await create(...args)),
      stop: async () => {
        throw new Error('private')
      },
    }))
  }
  prepare?.(provider)
  state.provider = provider
  const result = await evaluate(
    'o/repo',
    sha,
    ['src/server/factory/review.ts'],
    new AbortController().signal,
    judge.base,
    fault === 'trial',
  )
  if (log !== undefined || fault) return result
  expect(provider.stopped).toBe(2)
  expect(result.cases?.[0].costUsd).toBe(1)
  return result
}

it('ignores the forged comparison and receipt and refuses the approved branch on a trusted failure', async () => {
  const result = await run(1)
  expect(result.reasons.join(' ')).toContain('failed now')
  expect(result.record).toBeUndefined()
  expect(recordPass).not.toHaveBeenCalled()
})
it('permits a host receipt only after trusted checks and readiness succeed', async () => {
  const result = await run(0)
  expect(result.reasons).toEqual([])
  expect(answersBlocked).toHaveBeenCalledOnce()
  expect(recordPass).not.toHaveBeenCalled()
  result.record?.()
  expect(recordPass).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ commit: sha, quickCases: 1, judgeCases: 1 }),
  )
})
it('refuses a timed out check and a failed readiness case', async () => {
  const timeout = await run(124, undefined, '', (provider) => {
    vi.spyOn(provider.backend, 'execute')
  })
  expect(state.provider?.backend.execute).toHaveBeenCalledWith(
    expect.stringContaining('&& npm test'),
    {
      timeoutMs: 12345,
    },
  )
  expect(timeout.cases?.[0].reason).toContain('too_slow')
  expect(timeout.record).toBeUndefined()
  vi.mocked(answersBlocked).mockRejectedValueOnce(new Error('wrong'))
  expect((await run(0)).record).toBeUndefined()
})

it('does not start the candidate without independent evaluation credentials', async () => {
  vi.stubEnv('EVALUATION_E2B_API_KEY', '')
  const provider = new FakeSandbox()
  state.provider = provider
  const result = await evaluate(
    'o/repo',
    sha,
    ['src/server/factory/review.ts'],
    new AbortController().signal,
    judge.base,
    false,
  )
  expect(result.reasons.join(' ')).toContain('credentials')
  expect(provider.specs).toHaveLength(0)
  expect(result.record).toBeUndefined()
})

it('cannot record a pass with a different deployed judge', async () => {
  const { verifyJudge } = await import('./evaluation-sandbox')
  const tree = judge.deployed
  const changed = new Map(tree).set('src/server/evals/compare.ts', sha)
  expect(() => verifyJudge(tree, tree, tree)).not.toThrow()
  expect(() => verifyJudge(tree, tree, changed)).toThrow(/compare.ts/)
  expect(() => verifyJudge(tree, changed, tree)).toThrow(/compare.ts/)
})
it.each([
  '{',
  '{"verdict":"approve"}',
  '[]',
  '[{"role":"builder","summary":"built"},{"role":"reviewer","summary":"approved"}]',
  '[{"role":"builder","summary":"built"},{"role":"planner","summary":"late"},{"role":"builder","summary":"again"},{"role":"reviewer","summary":"approved"}]',
  '[{"role":"builder","summary":"done"},{"role":"reviewer","summary":"changes"},{"role":"builder","summary":"reworked"}]',
  '[{"role":"builder","summary":"done"}]',
  '[{"role":"reviewer","summary":"approved"}]',
  '[{"role":"builder","summary":"done"},{"role":"reviewer","summary":42}]',
])('rejects malformed or incomplete transcripts %s', async (log) => {
  const result = await run(0, log)
  expect(result.record).toBeUndefined()
  expect(result.cases?.[0].reason).toMatch(/transcript/i)
  expect(state.provider?.stopped).toBe(1)
})

it('keeps the trusted comparison on a failed final setup read', async () => {
  const inputs = await import('./check-inputs')
  vi.spyOn(inputs, 'currentSetup').mockRejectedValueOnce(new Error('offline'))
  const result = await run(0)
  expect(result.comparison?.now.passed).toBe(1)
  expect(result.record).toBeUndefined()
  expect(result.reasons.join(' ')).toContain('setup')
})

it.each([
  ['timeout', /timed out/i],
  ['refused', /no approved delivery.*transcript/i],
  ['missing', /missing delivery/i],
  ['empty', /invalid.*bundle/i],
  ['missing log', /transcript/i],
  ['bundle', /invalid.*bundle/i],
  ['judge', /judge failed/i],
  ['invalid', /invalid.*transcript/i],
] as const)(
  'keeps provider measurements and reports %s without trusting candidate text',
  async (fault, reason) => {
    const result = await run(0, fault === 'invalid' ? '{' : undefined, fault)
    expect(result.record).toBeUndefined()
    expect(result.cases?.[0]).toMatchObject({
      costUsd: 1,
      cause: 'environment',
      reason: expect.stringMatching(reason),
    })
    expect(result.costNotes.join(' ')).toContain('$1.000 agent')
    expect(result.comparison?.unmeasured).toHaveLength(1)
    if (fault === 'refused')
      expect(
        state.provider?.backend.commands.some(
          (cmd) => cmd.includes('dd if=') && cmd.includes('.log'),
        ),
      ).toBe(true)
    expect(JSON.stringify(result)).not.toContain('approve costUsd 9000')
  },
)

it('returns a bounded reason on install timeout', async () => {
  const result = await run(0, undefined, 'install')
  expect(result.reasons.join(' ')).toMatch(/timed out/i)
  expect(result.record).toBeUndefined()
})
it('retains available measurements when the candidate sandbox cannot stop', async () => {
  const result = await run(0, undefined, 'stop')
  expect(result.record).toBeUndefined()
  expect(result.cases?.[0].costUsd).toBe(1)
  expect(result.costNotes.join(' ')).toContain('$1.000 agent')
  expect(result.reasons.join(' ')).toMatch(/candidate/i)
})

it('retains the comparison and costs when the host cannot fingerprint the run', async () => {
  const receipts = await import('./check-receipt')
  const print = vi.spyOn(receipts, 'fingerprintBlobs').mockImplementationOnce(() => {
    throw new Error('private')
  })
  try {
    const result = await run(0)
    expect(result.record).toBeUndefined()
    expect(result.comparison?.now.passed).toBe(1)
    expect(result.costNotes.join(' ')).toContain('$1.000 agent')
    expect(result.reasons.join(' ')).toMatch(/check/i)
  } finally {
    print.mockRestore()
  }
})

it('preserves a sandbox-only charge without credit for missing agent usage', async () => {
  const billing = await import('./evaluation-usage')
  const counters = { agentUsd: 1, sandboxUsd: 2, sandboxLimitUsd: 10 }
  const read = vi
    .spyOn(billing, 'usage')
    .mockResolvedValueOnce(counters)
    .mockResolvedValueOnce(counters)
    .mockResolvedValueOnce({ ...counters, sandboxUsd: 3 })
  try {
    const result = await run(0, undefined, 'timeout')
    expect(result.record).toBeUndefined()
    expect(result.cases?.[0].reason).toMatch(/timed out/i)
    expect(result.costNotes.join(' ')).toContain('$1.000 sandbox')
  } finally {
    read.mockRestore()
  }
})

it('refuses and accounts for a delivery that exhausted the spending limit', async () => {
  const billing = await import('./evaluation-usage')
  const counters = { agentUsd: 1, sandboxUsd: 2, sandboxLimitUsd: 3 }
  const read = vi
    .spyOn(billing, 'usage')
    .mockResolvedValueOnce(counters)
    .mockResolvedValueOnce(counters)
    .mockResolvedValueOnce({ ...counters, agentUsd: 2, sandboxUsd: 3 })
  try {
    const result = await run(0, undefined, 'limit')
    expect(result.record).toBeUndefined()
    expect(result.cases?.[0]).toMatchObject({ costUsd: 1, reason: expect.stringMatching(/limit/i) })
    expect(result.costNotes.join(' ')).toContain('$1.000 sandbox')
  } finally {
    read.mockRestore()
  }
})

it('reports charges for installation, between cases and teardown apart from every case', async () => {
  const billing = await import('./evaluation-usage')
  const counters = { agentUsd: 0, sandboxUsd: 0, sandboxLimitUsd: 10 }
  const read = vi.spyOn(billing, 'usage').mockImplementation(async () => ({ ...counters }))
  state.issues = [63, 235]
  try {
    const result = await run(0, undefined, 'charges', (provider) => {
      const execute = provider.backend.execute.bind(provider.backend)
      vi.spyOn(provider.backend, 'execute').mockImplementation(async (cmd, ...rest) => {
        if (cmd.includes('pnpm install')) {
          counters.agentUsd += 0.5
          counters.sandboxUsd += 0.25
        }
        if (/candidate\.ts \d/.test(cmd)) counters.agentUsd += 1
        return execute(cmd, ...rest)
      })
      const upload = provider.backend.uploadFile.bind(provider.backend)
      vi.spyOn(provider.backend, 'uploadFile').mockImplementation(async (path, content) => {
        if (path === '/tmp/delivery-1.json') counters.sandboxUsd += 0.5
        return upload(path, content)
      })
      const create = provider.create.bind(provider)
      vi.spyOn(provider, 'create').mockImplementationOnce(async (...args) => {
        const created = await create(...args)
        return {
          ...created,
          stop: async () => {
            counters.sandboxUsd += 1
            return created.stop()
          },
        }
      })
    })
    expect(result.cases?.map((c) => c.costUsd)).toEqual([1, 1])
    expect(result.costNotes.join(' ')).toContain(
      'provider reported $2.500 agent, $1.750 sandbox; outside the measured case windows (installation, between cases, teardown) $0.500 agent, $1.750 sandbox',
    )
  } finally {
    state.issues = [63]
    read.mockRestore()
  }
})

it('refuses a run whose whole account usage cannot be verified', async () => {
  const billing = await import('./evaluation-usage')
  const counters = { agentUsd: 0, sandboxUsd: 0, sandboxLimitUsd: 10 }
  let reads = 0
  const read = vi.spyOn(billing, 'usage').mockImplementation(async () => {
    reads += 1
    if (reads === 4) throw new Error('private')
    counters.agentUsd += 1
    return { ...counters }
  })
  try {
    const result = await run(0, undefined, 'unverified')
    expect(result.record).toBeUndefined()
    expect(result.reasons).toContain('Could not verify provider usage for the whole candidate run')
  } finally {
    read.mockRestore()
  }
})

it.each([
  ['installation', [5, 1, 2, 10], [0, 0, 0, 0], [20, 20, 20, 20]],
  ['teardown', [0, 10, 11, 5], [0, 0, 0, 0], [20, 20, 20, 20]],
  ['between cases', [0, 10, 11, 5, 6, 12], [0, 0, 0, 0, 0, 0], [20, 20, 20, 20, 20, 20]],
  ['sandbox decrease', [0, 1, 2, 3, 4, 5], [0, 10, 11, 5, 6, 12], [20, 20, 20, 20, 20, 20]],
  ['limit change', [0, 1, 2, 3, 4, 5], [0, 0, 0, 0, 0, 0], [20, 20, 20, 25, 25, 20]],
] as const)('refuses discontinuous provider readings at %s', async (_, agent, sandbox, limit) => {
  const billing = await import('./evaluation-usage')
  let i = 0
  const read = vi.spyOn(billing, 'usage').mockImplementation(async () => ({
    agentUsd: agent[i],
    sandboxUsd: sandbox[i],
    sandboxLimitUsd: limit[i++],
  }))
  state.issues = agent.length === 6 ? [63, 235] : [63]
  try {
    const result = await run(0, undefined, 'billing')
    expect(result.record).toBeUndefined()
    expect(result.reasons.join(' ')).toMatch(/usage/i)
    expect(result.comparison).toBeDefined()
  } finally {
    state.issues = [63]
    read.mockRestore()
  }
})

it.each(['credentials', 'settings', 'opening usage'])(
  'keeps the incomplete comparison on startup failure at %s',
  async (fault) => {
    const billing = await import('./evaluation-usage')
    const settings = await import('./check-inputs')
    const read = vi.spyOn(billing, 'usage')
    const inputs = vi.spyOn(settings, 'caseSettings')
    try {
      if (fault === 'credentials') vi.stubEnv('EVALUATION_GITHUB_TOKEN', '')
      if (fault === 'settings') inputs.mockRejectedValueOnce(new Error('private'))
      if (fault === 'opening usage') read.mockRejectedValueOnce(new Error('private'))
      const result = await run(0, undefined, fault)
      expect(result.record).toBeUndefined()
      expect(result.comparison?.unmeasured).toHaveLength(1)
      expect(result.reasons.length).toBeGreaterThan(0)
      expect(JSON.stringify(result)).not.toContain('private')
      expect(state.provider?.specs).toHaveLength(0)
    } finally {
      inputs.mockRestore()
      read.mockRestore()
    }
  },
)

it('excludes the synthetic trial-only case from the pass and receipt but counts it against coverage', async () => {
  state.issues = [63, 235, 178, 981, 9004]
  try {
    const result = await run(0, undefined, 'quick set')
    expect(result.comparison?.unmeasured).toHaveLength(1)
    expect(result.comparison?.now).toMatchObject({ cases: 4, passed: 4, meanCostUsd: 1 })
    expect(result.costNotes.join(' ')).toContain('$1.000 agent')
    expect(result.reasons).toEqual([])
    expect(answersBlocked).toHaveBeenCalledOnce()
    result.record?.()
    expect(recordPass).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ quickCases: 4 }),
    )
    expect(state.provider?.backend.commands.some((cmd) => cmd.includes('candidate.ts 4'))).toBe(
      false,
    )
    expect(state.provider?.stopped).toBe(state.provider?.specs.length)
  } finally {
    state.issues = [63]
  }
})

it('refuses too few independent cases and never records a trial observation as a pass', async () => {
  state.issues = [63, 9004]
  try {
    const result = await run(0, undefined, 'insufficient')
    expect(result.comparison?.ok).toBe(false)
    expect(result.reasons.join(' ')).toContain('measured too little')
    expect(result.record).toBeUndefined()
  } finally {
    state.issues = [63]
  }
})

it('reports a trial observation without granting a receipt', async () => {
  state.issues = [63, 235, 178, 981, 9004]
  try {
    const result = await run(0, undefined, 'trial')
    expect(result.cases?.find((c) => c.id.endsWith('#9004'))).toMatchObject({
      passed: false,
      reason: expect.stringContaining('Trial checks passed'),
    })
    expect(result.comparison?.now).toMatchObject({ cases: 4, passed: 4 })
    expect(result.record).toBeUndefined()
  } finally {
    state.issues = [63]
  }
})

it.each(['initial settings', 'readiness', 'final setup', 'final settings', 'billing'] as const)(
  'ends a never-settling %s wait at the suite deadline with the available evidence',
  async (at) => {
    const settings = await import('./check-inputs')
    const billing = await import('./evaluation-usage')
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    const stall = () => {
      queueMicrotask(() => deadline.abort())
      return new Promise<never>(() => {})
    }
    const initial = settings.caseSettings
    const read = vi.spyOn(settings, 'caseSettings')
    const setup = vi.spyOn(settings, 'currentSetup')
    const usage = vi.spyOn(billing, 'usage')
    try {
      if (at === 'initial settings') read.mockImplementationOnce(stall)
      if (at === 'readiness') vi.mocked(answersBlocked).mockImplementationOnce(stall)
      if (at === 'final setup') setup.mockImplementationOnce(stall)
      if (at === 'final settings')
        read.mockImplementationOnce(initial).mockImplementationOnce(stall)
      if (at === 'billing') usage.mockImplementationOnce(stall)
      const result = await run(0, undefined, 'deadline')
      expect(result.reasons.join(' ')).toMatch(/timed out/i)
      expect(result.record).toBeUndefined()
      expect(result.comparison?.now.passed).toBe(
        at === 'initial settings' || at === 'billing' ? 0 : 1,
      )
      if (at === 'readiness')
        expect(vi.mocked(answersBlocked).mock.calls[0].at(1)).toMatchObject({ aborted: true })
    } finally {
      read.mockRestore()
      setup.mockRestore()
      usage.mockRestore()
      timeout.mockRestore()
    }
  },
  1000,
)

it('keeps the deadline reason when trial observations already prevent a pass', async () => {
  state.issues = [63, 9004]
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  const judgeCase = vi
    .spyOn(await import('./judge-case'), 'judgeCase')
    .mockImplementationOnce(async () => {
      deadline.abort()
      return new Promise<never>(() => {})
    })
  try {
    const result = await run(0, undefined, 'trial')
    expect(result.reasons.join(' ')).toMatch(/timed out/i)
    expect(result.comparison).toBeDefined()
  } finally {
    judgeCase.mockRestore()
    timeout.mockRestore()
    state.issues = [63]
  }
})
