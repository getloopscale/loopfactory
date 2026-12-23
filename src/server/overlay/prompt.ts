import type { Extras, OverlayRole } from '../../shared/overlay'
import { SKILLS } from '../factory/agent-plugin'
import type { CodingHarness, HarnessInput } from '../factory/harness'

export function forRole(agent: CodingHarness, role: OverlayRole, overlay?: Extras): CodingHarness {
  const skill = overlay?.skills.find((s) => s === role)
  const parts = [skill && SKILLS[skill], overlay?.instructions[role]].filter(Boolean)
  if (!parts.length) return agent
  const append = (input: HarnessInput) => ({
    ...input,
    prompt:
      input.prompt +
      '\n\nAdditional project instructions for the ' +
      role +
      ' (factory rules still apply)\n' +
      parts.join('\n'),
  })
  const wrapped: CodingHarness = Object.create(agent)
  wrapped.run = (backend, input) => agent.run(backend, append(input))
  if (agent.resume)
    wrapped.resume = (backend, id, input) => agent.resume!(backend, id, append(input))
  return wrapped
}
