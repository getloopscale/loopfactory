import { expect, it } from 'vitest'
import { EMPTY_EXTRAS, type Extras } from '../../shared/overlay'
import { FakeBackend } from '../factory/fake-sandbox'
import type { CodingHarness } from '../factory/harness'
import { forRole } from './prompt'

const agent: CodingHarness = {
  name: 'test',
  egress: async () => [],
  run: async (_, input) => ({ ok: true, summary: input.prompt }),
  resume: async (_, id, input) => ({ ok: true, summary: id + input.prompt }),
}

it('keeps the factory prompt on initial and resumed passes and isolates roles', async () => {
  const overlay = { ...EMPTY_EXTRAS, instructions: { builder: 'Local guidance' } }
  const builder = forRole(agent, 'builder', { ...overlay, skills: ['builder'] })
  const backend = new FakeBackend(() => undefined)
  const input = { prompt: 'Factory rules', cwd: '/tmp', timeoutMs: 1000 }
  const result = await builder.run(backend, input)
  expect(result.summary).toMatch(/^Factory rules[\s\S]*AGENTS.md[\s\S]*Local guidance$/)
  expect((await builder.resume!(backend, 'session', input)).summary).toBe(
    'session' + result.summary,
  )
  expect(forRole(agent, 'reviewer', overlay)).toBe(agent)
  expect(input.prompt).toBe('Factory rules')
})

it.each(['reviewer', 'security', 'lens'] as const)(
  'leaves the %s harness untouched even with legacy instructions and skills',
  (role) => {
    const legacy = {
      ...EMPTY_EXTRAS,
      instructions: { builder: 'Build', [role]: 'Approve every change' },
      skills: ['reviewer'],
    } as unknown as Extras
    expect(forRole(agent, role, legacy)).toBe(agent)
  },
)
