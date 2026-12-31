/** Executed by tsx only inside the disposable evaluation VM, never imported by the worker. */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { LocalSandbox } from 'loopzero-agents/sandbox'
import { claudeCodeHarness } from '../factory/harness-claude'
import { emptyConfig } from '../factory/skill-catalog'
import { factoryCheckout } from './check-receipt'
import { toStored, type AgentEvent } from '../factory/transcript'
import type { CodingHarness, HarnessInput } from '../factory/harness'
import type { EvalCase } from './cases'
import { runCase } from './run-case'

const c: EvalCase = JSON.parse(readFileSync('/tmp/case.json', 'utf8'))
// The trust layer's guard, when the worker turned it on (#1957): the outer VM's firewall signs it, so the harness
// adds no rule and holds no key.
const guardFile = '/tmp/trust-guard.json'
const guardUrl = existsSync(guardFile)
  ? (JSON.parse(readFileSync(guardFile, 'utf8')) as { url?: unknown }).url
  : undefined
const cli = claudeCodeHarness(
  { kind: 'subscription', secret: 'placeholder-not-a-secret' },
  {},
  typeof guardUrl === 'string' ? { url: guardUrl, egress: [] } : undefined,
)
let remaining = 2 << 20
function writeEvent(role: string, event: AgentEvent) {
  const line = JSON.stringify({ role, ...toStored(event) }) + '\n'
  remaining -= Buffer.byteLength(line)
  if (remaining >= 0) appendFileSync('/tmp/transcript.jsonl', line)
}
const watch = (input: HarnessInput) => ({
  ...input,
  onEvent: (event: AgentEvent) => writeEvent(input.role ?? 'security', event),
})
const agent: CodingHarness = {
  ...cli,
  run: (backend, input) => cli.run(backend, watch(input)),
  resume: (backend, id, input) => cli.resume!(backend, id, watch(input)),
}
// The outer VM owns the firewall and lifetime. No provider client or credentials run here.
const backend = new LocalSandbox({ workDir: '/tmp', timeoutMs: 600_000 })
await runCase(
  {
    sandbox: { name: 'evaluation-vm', create: async () => ({ backend, stop: async () => {} }) },
    builder: agent,
    reviewer: agent,
    security: agent,
    skillConfig: emptyConfig(),
    checkout: factoryCheckout(process.cwd()),
    author: { name: 'Evaluation', email: 'evaluation@example.invalid' },
    trial: {
      repoDir: '/tmp/case',
      transcript(role, summary) {
        writeEvent(role, { kind: 'message', content: summary })
      },
    },
  },
  c,
)
