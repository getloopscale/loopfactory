import { buildAssistant, type AssistantSpec } from '../factory/assistant'
import { assistModel } from '../factory/models'
import { roles } from '../panel/policy'

import { BUSINESS_ASSIST_INSTRUCTIONS } from './prompts/assist'
import { proposeTool } from './tools/propose'

/**
 * The people on the owner's list who create requests on the business board (#1193), and the owner. Nobody else: it
 * spends the factory's model credit.
 */
export const policy = roles('requester', 'pm')

/**
 * What it may do: write a suggestion and hand it back through `propose`, nothing else. Unlike the owner's `assist`
 * it gets no knowledge base (`knowledge: false`): the base holds the owner's private rules and the notes of every
 * project, and a requester may see only their own requests, so nothing of it is theirs to read.
 */
export const ASSIST_BUSINESS_SPEC: AssistantSpec = {
  system: BUSINESS_ASSIST_INSTRUCTIONS,
  tools: { propose: proposeTool },
  asks: {},
  maxInput: 12_000,
  knowledge: false,
}

/**
 * The assistant under the business board's text boxes, served at `POST /api/agents/assist-business`, with
 * instructions of its own: a request sized to its kind, or an answer. The owner's own assistant stays owner-only.
 */
export default buildAssistant(assistModel(), ASSIST_BUSINESS_SPEC, 'assist-business')
