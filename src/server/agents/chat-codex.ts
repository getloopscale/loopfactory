import { chatAgent } from '../factory/chat-agent'
import { chatCodexModel } from '../factory/models'
import { chatPolicy } from '../panel/policy'

/**
 * The owner talks to the assistant, and a `release_check` key acts through it only as its scope allows: its tools
 * check the subject of each turn before they act (#1815).
 */
export const policy = chatPolicy

/**
 * The assistant on the owner's ChatGPT subscription, served at `POST /api/agents/chat-codex`. The login is
 * the OpenAI device login the framework offers, made from the panel (Setup); `FACTORY_CHAT_CODEX_MODEL`
 * changes the model.
 */
export default chatAgent(chatCodexModel())
