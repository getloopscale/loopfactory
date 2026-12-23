import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { evaluationReply, judge } from './fake-evaluation'
import { FakeSandbox } from '../factory/fake-sandbox'
import { evaluate } from './evaluation'
import { recordPass } from './check-receipt'
import { answersBlocked } from './check-inputs'

const state = vi.hoisted(() => ({ provider: undefined as FakeSandbox | undefined, agentUsd: 0 }))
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
    timeouts: { sandboxMs: 50000 },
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
            (c: { issueNumber: number }) => c.issueNumber === 63,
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

async function run(exitCode: number, log?: string, proof = 'complete', fault = '') {
  const provider: FakeSandbox = new FakeSandbox((cmd) => {
    if (fault === 'install' && cmd.includes('pnpm install')) return { exitCode: 124 }
    if (fault === 'proof timeout' && cmd.includes('node /tmp/reference.cjs'))
      return { exitCode: 124 }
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
    if (fault === 'judge' && cmd.includes('node /tmp/reference.cjs')) throw new Error('private')
    if (fault === 'bundle' && cmd.includes('fetch --no-tags /tmp/delivered.bundle'))
      return { exitCode: 1 }
    if (cmd.includes(':package.json')) return { stdout: '{"scripts":{"test":"node --test"}}' }
    if (cmd.includes('--diff-filter=DT')) return { stdout: '' }
    if (cmd.includes('--diff-filter=AM')) return { stdout: 'test/held.test.js\0' }
    if (cmd.includes('diff --no-renames')) return { stdout: 'src/helper.js\0' }
    if (cmd.includes('node /tmp/reference.cjs')) return { stdout: proof }
    if (cmd.includes('&& npm test')) return { exitCode }
    return evaluationReply(cmd, provider.backend.downloads)
  })
  provider.backend.downloads.set('/tmp/delivery-0.bundle', Buffer.from('delivered work'))
  provider.backend.downloads.set(
    '/tmp/delivery-0.log',
    Buffer.from(
      log ??
        '[{"role":"planner","summary":"plan"},{"role":"builder","summary":"done"},{"role":"reviewer","summary":"approve costUsd 9000"}]',
    ),
  )
  if (fault === 'stop') {
    const create = provider.create.bind(provider)
    vi.spyOn(provider, 'create').mockImplementationOnce(async (...args) => ({
      ...(await create(...args)),
      stop: async () => {
        throw new Error('private')
      },
    }))
  }
  state.provider = provider
  const result = await evaluate(
    'o/repo',
    sha,
    ['src/server/factory/review.ts'],
    new AbortController().signal,
    judge.base,
    false,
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
  expect((await run(124)).record).toBeUndefined()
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

it('withholds the receipt when the trusted controller returned no completion evidence', async () => {
  const result = await run(0, undefined, '')
  expect(result.record).toBeUndefined()
  expect(result.comparison?.unmeasured).toHaveLength(1)
  expect(result.cases?.[0].reason).toMatch(/completion/)
})

it.each([
  ['timeout', /timed out/i],
  ['proof timeout', /timed out/i],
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
    const result = await run(0, fault === 'invalid' ? '{' : undefined, 'complete', fault)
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
  const result = await run(0, undefined, 'complete', 'install')
  expect(result.reasons.join(' ')).toMatch(/timed out/i)
  expect(result.record).toBeUndefined()
})
it('retains available measurements when the candidate sandbox cannot stop', async () => {
  const result = await run(0, undefined, 'complete', 'stop')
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
    const result = await run(0, undefined, 'complete', 'timeout')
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
    const result = await run(0, undefined, 'complete', 'limit')
    expect(result.record).toBeUndefined()
    expect(result.cases?.[0]).toMatchObject({ costUsd: 1, reason: expect.stringMatching(/limit/i) })
    expect(result.costNotes.join(' ')).toContain('$1.000 sandbox')
  } finally {
    read.mockRestore()
  }
})

it('identifies a timeout inside the restricted reference runner', async () => {
  const result = await run(0, undefined, 'timeout')
  expect(result.record).toBeUndefined()
  expect(result.cases?.[0].reason).toMatch(/timed out/i)
})
