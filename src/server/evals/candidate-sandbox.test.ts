import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { FakeSandbox } from '../factory/fake-sandbox'
import { evaluationAccess, runCandidate, TRUST_GUARD_FILE } from './candidate-sandbox'
import type { EvalCase } from './cases'

const c: EvalCase = JSON.parse(readFileSync('evals/cases.json', 'utf8'))[0]
const sha = 'a'.repeat(40)
const head = 'b'.repeat(40)
const PRODUCTION_TRUST_KEY = 'loopscale_live_' + 'pr0duct10nk3y0123456789'
const framed = (text: string) => ({ stdout: Buffer.from(text).toString('base64') + '.' })

it('refuses production credentials alone', () => {
  expect(() =>
    evaluationAccess({
      E2B_API_KEY: 'prod',
      CLAUDE_CODE_OAUTH_TOKEN: 'prod',
      GITHUB_TOKEN: 'prod',
    }),
  ).toThrow('Missing evaluation credentials')
})

it('uses a pinned checkout and passes only the case, with evaluation credentials on the firewall', async () => {
  const sandbox = new FakeSandbox((command) => {
    if (command.includes('dd if='))
      return framed(
        command.includes('delivery.bundle')
          ? `# v2 git bundle\n${head} HEAD\n\nPACK`
          : 'reviewer approved',
      )
    return { stdout: '{"passed":true}' }
  })
  // The candidate can write anything in its VM. Only the two bounded artifacts cross back.
  sandbox.backend.downloads.set('/tmp/result.json', Buffer.from('{"passed":true}'))
  const env = {
    FACTORY_EVALUATION_E2B_API_KEY: 'sandbox-key',
    FACTORY_EVALUATION_CLAUDE_TOKEN: 'agent-login',
    FACTORY_EVALUATION_GITHUB_TOKEN: 'read-only',
    DATABASE_URL: 'production-db',
    GITHUB_APP_PRIVATE_KEY_PATH: 'production-app',
    E2B_API_KEY: 'production-provider',
  }
  const access = evaluationAccess(env)
  const result = await runCandidate(
    { ...access, sandbox },
    'owner/factory',
    sha,
    c,
    new AbortController().signal,
  )
  expect(result.delivery.sha).toBe(head)
  expect(sandbox.backend.commands.filter((command) => command.includes('dd if='))).toEqual([
    expect.stringContaining('/tmp/delivery.bundle'),
    expect.stringContaining('/tmp/transcript.jsonl'),
  ])
  expect([...sandbox.backend.files]).toEqual([['/tmp/case.json', JSON.stringify(c)]])
  const inside = JSON.stringify([sandbox.backend.commands, [...sandbox.backend.files]])
  for (const value of [
    ...Object.values(env),
    '.env.local',
    'DATABASE_URL',
    '.state/knowledge',
    'loopfactory-evals',
  ])
    expect(inside).not.toContain(value)
  expect(sandbox.ran[0].command).toContain(`fetch --no-tags origin ${sha}`)
  expect(sandbox.ran[0].command).toContain(c.baseSha)
  expect(sandbox.ran[0].egress[0].headers).toBeDefined()
  expect(sandbox.ran[1].command).toContain(
    `update-ref 'refs/remotes/origin/${c.integrationBranch}' ${c.baseSha}`,
  )
  expect(sandbox.ran[1].command).toContain(`git checkout --detach ${sha}`)
  expect(sandbox.ran[1].egress.filter((r) => r.headers)).toEqual([
    { domain: 'api.anthropic.com', headers: { authorization: 'Bearer agent-login' } },
  ])
  expect(sandbox.specs[0].cacheKey).toBeUndefined()
  expect(sandbox.stopped).toBe(1)
})

it('signs the trust host on the VM firewall and writes no key (#1957)', async () => {
  const sandbox = new FakeSandbox((command) =>
    command.includes('dd if=')
      ? framed(command.includes('delivery.bundle') ? `# v2 git bundle\n${head} HEAD\n\nPACK` : 'ok')
      : { stdout: '' },
  )
  sandbox.backend.downloads.set('/tmp/result.json', Buffer.from('{"passed":true}'))
  const key = 'loopscale_live_' + 'evalk3y0123456789abcdef'
  const access = evaluationAccess({
    FACTORY_EVALUATION_E2B_API_KEY: 'sandbox-key',
    FACTORY_EVALUATION_CLAUDE_TOKEN: 'agent-login',
    FACTORY_EVALUATION_GITHUB_TOKEN: 'read-only',
    FACTORY_TRUST_BASE_URL: 'https://app.getloopscale.com/v1/trust',
    FACTORY_TRUST_TOKEN: PRODUCTION_TRUST_KEY,
    FACTORY_EVALUATION_TRUST_TOKEN: key,
  })
  await runCandidate({ ...access, sandbox }, 'owner/factory', sha, c, new AbortController().signal)
  expect(sandbox.ran[1].egress).toContainEqual({
    domain: 'app.getloopscale.com',
    headers: { authorization: `Bearer ${key}` },
  })
  expect(sandbox.backend.files.get(TRUST_GUARD_FILE)).toBe(
    JSON.stringify({ url: 'https://app.getloopscale.com/v1/trust/guard' }),
  )
  const inside = JSON.stringify([sandbox.backend.commands, [...sandbox.backend.files]])
  expect(inside).not.toContain('loopscale_live_')
  // The VM runs the candidate's own code: the production key is on no rule of its firewall.
  expect(JSON.stringify(sandbox.ran.map((r) => r.egress))).not.toContain(PRODUCTION_TRUST_KEY)
})

it("never puts the factory's own trust key on the evaluation VM's firewall (#1957)", () => {
  const base = {
    FACTORY_EVALUATION_E2B_API_KEY: 'sandbox-key',
    FACTORY_EVALUATION_CLAUDE_TOKEN: 'agent-login',
    FACTORY_EVALUATION_GITHUB_TOKEN: 'read-only',
    FACTORY_TRUST_BASE_URL: 'https://app.getloopscale.com/v1/trust',
    FACTORY_TRUST_TOKEN: PRODUCTION_TRUST_KEY,
  }
  // With the trust layer on, an evaluation needs a key of its own, as for every other evaluation credential.
  expect(() => evaluationAccess(base)).toThrow(/FACTORY_EVALUATION_TRUST_TOKEN/)
  expect(() => evaluationAccess(base)).not.toThrow(new RegExp(PRODUCTION_TRUST_KEY))
  // The production key under the evaluation's name is refused too.
  expect(() =>
    evaluationAccess({ ...base, FACTORY_EVALUATION_TRUST_TOKEN: PRODUCTION_TRUST_KEY }),
  ).toThrow(/FACTORY_EVALUATION_TRUST_TOKEN must not be FACTORY_TRUST_TOKEN/)
  expect(() => evaluationAccess({ ...base, FACTORY_EVALUATION_TRUST_TOKEN: 'sk-other' })).toThrow(
    /FACTORY_EVALUATION_TRUST_TOKEN must be a LoopScale Console key/,
  )
  // With the trust layer off, no trust rule and no key is needed.
  expect(
    evaluationAccess({ ...base, FACTORY_TRUST_BASE_URL: undefined, FACTORY_TRUST_TOKEN: undefined })
      .trust,
  ).toBeUndefined()
})

it('stops the sandbox when the delivery is malformed', async () => {
  const sandbox = new FakeSandbox(() => framed('forged receipt'))
  await expect(
    runCandidate(
      { sandbox, github: 'read', login: 'agent' },
      'owner/factory',
      sha,
      c,
      new AbortController().signal,
    ),
  ).rejects.toThrow('Incomplete')
  expect(sandbox.stopped).toBe(1)
})

it('keeps the delivery for judgement when the candidate omits the transcript', async () => {
  const sandbox = new FakeSandbox((command) => {
    if (command.includes('delivery.bundle')) return framed(`# v2 git bundle\n${head} HEAD\n\nPACK`)
    if (command.includes('transcript.jsonl')) return { exitCode: 1 }
  })
  const result = await runCandidate(
    { sandbox, github: 'read', login: 'agent' },
    'owner/factory',
    sha,
    c,
    new AbortController().signal,
  )
  expect(result.delivery.sha).toBe(head)
  expect(result.transcript).toBeUndefined()
  expect(sandbox.stopped).toBe(1)
})

it('discards excessive stdout and stderr in the VM for setup and the runner', async () => {
  const noisy: string[] = []
  const sandbox = new FakeSandbox((command) => {
    if (command.includes('dd if='))
      return framed(
        command.includes('delivery.bundle') ? `# v2 git bundle\n${head} HEAD\n\nPACK` : 'approved',
      )
    // Replace every external operation with a noisy shell function, retaining the actual redirections.
    const probe = spawnSync(
      'bash',
      [
        '-c',
        `
      git() { head -c 200000 /dev/zero; head -c 200000 /dev/zero >&2; }
      pnpm() { git; }
      cd() { :; }
      ${command}
    `,
      ],
      { maxBuffer: 4096 },
    )
    if (probe.status !== 0 || probe.stdout.length || probe.stderr.length) noisy.push(command)
  })
  const result = await runCandidate(
    { sandbox, github: 'read', login: 'agent' },
    'owner/factory',
    sha,
    c,
    new AbortController().signal,
  )
  expect(result.delivery.sha).toBe(head)
  expect(noisy).toEqual([])
})

it('finds HEAD after a long prerequisite subject in a bounded bundle', async () => {
  const sandbox = new FakeSandbox((command) => {
    if (command.includes('delivery.bundle'))
      return framed(`# v2 git bundle\n-${c.baseSha} ${'x'.repeat(5000)}\n${head} HEAD\n\nPACK`)
    if (command.includes('transcript.jsonl')) return framed('approved')
  })
  const result = await runCandidate(
    { sandbox, github: 'read', login: 'agent' },
    'owner/factory',
    sha,
    c,
    new AbortController().signal,
  )
  expect(result.delivery.sha).toBe(head)
})

// "Could not obtain the delivery" carries this message, so it says where the delivery was lost (#1949).
it.each([
  ['fetch', { exitCode: 128 }, 'fetching the candidate and the case exited with 128'],
  ['pnpm install', { exitCode: 0, timedOut: true }, 'checking out and installing the candidate timed out'],
])('names the step that failed when %s fails', async (step, outcome, message) => {
  const sandbox = new FakeSandbox((command) => (command.includes(step) ? outcome : undefined))
  await expect(
    runCandidate(
      { sandbox, github: 'read', login: 'agent' },
      'owner/factory',
      sha,
      c,
      new AbortController().signal,
    ),
  ).rejects.toThrow(`Evaluation command failed: ${message}`)
  expect(sandbox.stopped).toBe(1)
})
