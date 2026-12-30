import { chatAgent } from '../factory/chat-agent'
import { chatModel } from '../factory/models'
import { chatPolicy } from '../panel/policy'

/**
 * The owner talks to the assistant, and a `release_check` key acts through it only as its scope allows: its tools
 * check the subject of each turn before they act (#1815).
 */
export const policy = chatPolicy

/**
 * The assistant on OpenRouter, served at `POST /api/agents/chat`. `FACTORY_CHAT_MODEL` changes the model;
 * it needs `OPENROUTER_API_KEY` on the server.
 */
export default chatAgent(chatModel())
