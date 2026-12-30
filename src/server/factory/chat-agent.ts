import { defineAgentSource, type ContextualTool } from 'loopzero-agents'

import { CHAT_INSTRUCTIONS } from '../agents/prompts/chat'
import {
  answerIssueTool,
  answerQuestionTool,
  readIssueTool,
  backlogProgressTool,
  createIssueTool,
  factoryStatusTool,
  issueDetailTool,
  listTasksTool,
  requestChangesTool,
  retryTaskTool,
  startIssueTool,
  startJobTool,
  taskDetailTool,
} from '../agents/tools/chat'
import { HISTORY_TOOLS } from '../agents/tools/history'
import { ActionRefused } from '../panel/actions'
import { chatActRefusal, type ChatSubject } from '../panel/chat-access'

import { buildAssistant, type AssistantSpec } from './assistant'

export const CHAT_SPEC: AssistantSpec = {
  system: CHAT_INSTRUCTIONS,
  tools: {
    factory_status: factoryStatusTool,
    list_tasks: listTasksTool,
    task_detail: taskDetailTool,
    issue_detail: issueDetailTool,
    read_issue: readIssueTool,
    backlog_progress: backlogProgressTool,
    retry_task: retryTaskTool,
    request_changes: requestChangesTool,
    start_job: startJobTool,
    create_issue: createIssueTool,
    start_issue: startIssueTool,
    answer_issue: answerIssueTool,
    answer_question: answerQuestionTool,
    ...HISTORY_TOOLS,
  },
  asks: {
    retry_task: 'Start this task again from the beginning?',
    request_changes: 'Send this work back to the agent with this note?',
    start_job: 'Open this issue and start the factory on it?',
    create_issue: 'Open this issue, without starting the factory on it?',
    start_issue: 'Add the factory label to this existing issue?',
    answer_issue: 'Post this answer on the existing issue and continue the waiting task?',
    answer_question: 'Record this answer, continue the task and post the answer on GitHub?',
  },
}

/** The tools the assistant may call: the ones it declares, and no built-in the SDK gives every agent. */
export const CHAT_TOOLS = Object.keys(CHAT_SPEC.tools)

/** The changes it may make, each behind the owner's approval. */
export const ACTING_TOOLS = Object.keys(CHAT_SPEC.asks)

/**
 * An acting tool that first asks whether the subject of the turn may make this call (`chat-access.ts`), and is
 * refused with the reason before it touches anything when it may not (#1815).
 */
export function guardedTool(tool: ContextualTool, subject: ChatSubject): ContextualTool {
  return {
    ...tool,
    handler: async (input, ctx) => {
      const refusal = chatActRefusal(subject, tool.name, input)
      if (refusal !== null) throw new ActionRefused(refusal)
      return tool.handler(input, ctx)
    },
  }
}

/** The chat's tools for one subject: every acting one checks that subject before it acts. */
export function chatSpecFor(subject: ChatSubject): AssistantSpec {
  const acting = new Set(ACTING_TOOLS)
  return {
    ...CHAT_SPEC,
    tools: Object.fromEntries(
      Object.entries(CHAT_SPEC.tools).map(([name, tool]) => [
        name,
        acting.has(name) ? guardedTool(tool, subject) : tool,
      ]),
    ),
  }
}

/**
 * The chat assistant on a model: OpenRouter, or the owner's ChatGPT subscription. It is looked up for each turn,
 * so its acting tools hold the subject the turn is made as (the owner, or a machine key as itself).
 */
export const chatAgent = (model: string) =>
  defineAgentSource(async (run) =>
    buildAssistant(model, chatSpecFor(((await run.subject?.()) ?? null) as ChatSubject), 'chat'),
  )
