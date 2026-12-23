import { OVERLAY_ROLES, type Extras, type OverlayRole } from '../../shared/overlay'
import { SKILLS } from '../factory/agent-plugin'
import type { CodingHarness, HarnessInput } from '../factory/harness'

export function forRole(
  agent: CodingHarness,
  role: OverlayRole | 'reviewer' | 'security' | 'lens',
  overlay?: Extras,
): CodingHarness {
  // Stored overlays may predate the policy. Gate prompts never receive project text or skills.
  const allowed = OVERLAY_ROLES.find((candidate) => candidate === role)
  if (!allowed) return agent
  const skill = overlay?.skills.find((s) => s === role)
  const parts = [skill && SKILLS[skill], overlay?.instructions[allowed]].filter(Boolean)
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
