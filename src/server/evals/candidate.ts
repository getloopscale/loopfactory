// Executed by tsx only in the isolated candidate checkout. The outer sandbox owns
// isolation, the checkout and the firewall for every pass of this process.
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { LocalSandbox } from 'loopzero-agents/sandbox'
import { harnessRegistry } from '../factory/harness-registry'
import type { CaseSettings } from './check-inputs'
import type { EvalCase } from './cases'
import { runCase } from './run-case'

const execute = promisify(execFile)
async function main() {
  if (process.cwd() !== '/tmp/candidate') throw new Error('Expected the isolated checkout')
  const index = Number(process.argv[2])
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Missing case')
  const prefix = '/tmp/delivery-' + index
  const { c, roles } = JSON.parse(await readFile(prefix + '.json', 'utf8')) as {
    c: EvalCase
    roles: CaseSettings
  }
  const registry = harnessRegistry({
    OPENAI_API_KEY: 'placeholder',
    ANTHROPIC_API_KEY: 'placeholder',
    OPENROUTER_API_KEY: 'placeholder',
  })
  const agent = ({ name, model, effort }: CaseSettings['builder']) =>
    registry[name]({ model, effort })
  const preparedBase = '/tmp/base-' + index
  const backend = new LocalSandbox({
    workDir: preparedBase,
    timeoutMs: 600000,
    maxOutputBytes: 16 * 1024 * 1024,
  })
  const transcript: { role: string; summary: string }[] = []
  const result = await runCase(
    {
      sandbox: { name: 'evaluation', create: async () => ({ backend, stop: async () => {} }) },
      preparedBase,
      author: { name: 'Evaluation', email: 'eval@example.invalid' },
      timeouts: roles.timeouts,
      builder: agent(roles.builder),
      reviewer: agent(roles.reviewer),
      planner: roles.planner ? agent(roles.planner) : undefined,
      security: roles.security ? agent(roles.security) : null,
      lens: roles.lens ? agent(roles.lens) : undefined,
      transcript: (role, summary) => transcript.push({ role, summary }),
    },
    c,
  )
  await writeFile(prefix + '.log', JSON.stringify(transcript))
  if (!result.passed) throw new Error('No approved delivery')
  await execute('git', [
    '-C',
    preparedBase,
    'bundle',
    'create',
    prefix + '.bundle',
    'HEAD',
    '^' + c.baseSha,
  ])
}

void main().catch(() => {
  process.exitCode = 1
})
