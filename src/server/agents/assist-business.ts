import { buildAssistant } from '../factory/assistant'
import { assistModel } from '../factory/models'
import { roles } from '../panel/policy'

import { ASSIST_INSTRUCTIONS } from './prompts/assist'
import { proposeTool } from './tools/propose'

/**
 * The people on the owner's list who create requests on the business board (#1193), and the owner. Nobody else: it
 * spends the factory's model credit.
 */
export const policy = roles('requester', 'pm')

/**
 * The assistant under the business board's text boxes, served at `POST /api/agents/assist-business`. It is the
 * owner's `assist` with the same instructions and the one tool that hands a suggestion back (`propose`), opened to the
 * business roles; the owner's own assistant stays owner-only. Like every assistant it reads the knowledge base.
 */
export default buildAssistant(assistModel(), {
  system: ASSIST_INSTRUCTIONS,
  tools: { propose: proposeTool },
  asks: {},
  maxInput: 12_000,
})
