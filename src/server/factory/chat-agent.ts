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

/** The chat assistant on a model: OpenRouter, or the owner's ChatGPT subscription. */
export const chatAgent = (model: string) => buildAssistant(model, CHAT_SPEC, 'chat')
