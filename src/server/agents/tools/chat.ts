import { tool } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../db'
import { effectiveEnv } from '../../factory/settings'
import { backlogProgress, describeTask, factoryStatus, findTasks } from '../../factory/chat-tools'
import { actionDeps, businessDeps, workDeps } from '../../panel/deps'
import { requestChanges, retry } from '../../panel/actions'
import { answerRequest, readChatIssue, answerChatQuestion } from '../../panel/business-board'
import { createJob, enabledRepository, startIssue } from '../../panel/work'

/** Reading: free. These return facts about the factory, and nothing that can change it. */

export const factoryStatusTool = tool('factory_status')
  .describe(
    'The state of the factory now: tasks by stage, the repositories it works in and how each is set up, how it is configured, and the progress of the backlog feeder.',
  )
  .input(z.object({}))
  .execute(async () => factoryStatus(getDb(), await effectiveEnv(getDb())))
  .build()

export const listTasksTool = tool('list_tasks')
  .describe(
    'List tasks, the most recently active first. Filter by stage (failed, done, build, waiting, handoff, released...), by the lane of the board as the screen writes it (Needs you, To do, Building, Integrating, Awaiting release, Released, Cancelled) or by the finer state inside a lane (Queued, Working, Waiting for you, Will retry itself, Merge, Delivered, Released, Already resolved, Needs a person), both in `column`, or by part of the repository name. Each task comes with its `lane` and its finer `column`.',
  )
  .input(
    z.object({
      stage: z.string().max(20).optional(),
      column: z.string().max(30).optional(),
      repository: z.string().max(100).optional(),
      limit: z
        .number()
        .int()
        .min(1)
        .max(40)
        .optional()
        .describe('Leave it out unless you need fewer; the default is 15.'),
    }),
  )
  .execute(async (input) => findTasks(getDb(), input))
  .build()

export const taskDetailTool = tool('task_detail')
  .describe(
    'One task in detail: its waitingQuestion (id and text), latest events, the checks that ran and the review of the work.',
  )
  .input(z.object({ id: z.number().int().positive() }))
  .execute(async ({ id }) => describeTask(getDb(), id))
  .build()

const issueTarget = z.object({
  repository: z.string().trim().min(1).max(200).describe('owner/name of an enabled repository'),
  issueNumber: z.number().int().positive().describe('GitHub issue number, not a task ID'),
})

export const issueDetailTool = tool('issue_detail')
  .describe(
    'Show a GitHub issue’s description, labels and comments directly in the panel, even without a factory task. No approval or label is needed.',
  )
  .input(issueTarget)
  .execute(async ({ repository, issueNumber }) => {
    // For this display, only the panel fetches untrusted GitHub text. Keep it out of the model and chat history.
    const { fullName } = await enabledRepository({ db: getDb() }, repository)
    return `Panel will load ${fullName}#${issueNumber}`
  })
  .build()

export const readIssueTool = tool('read_issue')
  .describe(
    'Read a GitHub issue, its state and all comments, plus its factory task and current question if any.',
  )
  .input(issueTarget)
  .execute(async (input) => readChatIssue(businessDeps(), input))
  .build()

export const backlogProgressTool = tool('backlog_progress')
  .describe(
    'How far the backlog feeder got: items tried, how many ended each way, and the ones that need attention with the reason.',
  )
  .input(z.object({}))
  .execute(
    async () => backlogProgress() ?? { note: 'the backlog feeder has not run on this machine' },
  )
  .build()

/**
 * Acting: each of these asks the owner first (`.approval` in the agent), because it changes the real world:
 * it runs an agent, opens an issue, or sends work back.
 */

export const retryTaskTool = tool('retry_task')
  .describe(
    'Start a failed or handed-over task again from the beginning. Its branch and pull request are deleted first.',
  )
  .input(z.object({ id: z.number().int().positive() }))
  .execute(async ({ id }) => {
    await retry(actionDeps(), id)
    return `Task ${id} was started again.`
  })
  .build()

export const requestChangesTool = tool('request_changes')
  .describe('Send a pull request back to the agent with a precise note about what to change.')
  .input(z.object({ id: z.number().int().positive(), note: z.string().min(3).max(4000) }))
  .execute(async ({ id, note }) => {
    await requestChanges(actionDeps(), id, note)
    return `Task ${id} was sent back with the note.`
  })
  .build()

export const answerIssueTool = tool('answer_issue')
  .describe(
    'Post the owner’s answer as a comment on an existing GitHub issue and continue its waiting task. Use the task and waitingQuestion from task_detail.',
  )
  .input(
    z.object({
      repository: z.string().trim().min(1).max(200),
      issueNumber: z.number().int().positive(),
      taskId: z.number().int().positive(),
      questionId: z.number().int().positive(),
      answer: z.string().trim().min(1).max(4000),
    }),
  )
  .execute(async ({ taskId, questionId, answer, repository, issueNumber }) => {
    // Both chat endpoints are owner-only. The model supplies no identity.
    const owner = { id: 'owner', role: 'owner', actor: 'owner:chat' }
    const { commentId } = await answerRequest(businessDeps(), owner, taskId, questionId, answer, {
      repository,
      issueNumber,
    })
    const issue = `${repository}#${issueNumber}`
    return commentId === null
      ? `Answer saved for task ${taskId}, but the comment on ${issue} was not confirmed. Check the business board before retrying.`
      : `Posted the answer as a comment on ${issue}.`
  })
  .build()

export const answerQuestionTool = tool('answer_question')
  .describe(
    "Record the owner's answer, queue continuation and post it on the GitHub issue. Retry an unconfirmed post with the same answer.",
  )
  .input(
    issueTarget.extend({
      questionId: z.number().int().positive().describe('Question ID returned by read_issue'),
      answer: z.string().max(4000).regex(/\S/),
    }),
  )
  .execute(async (input) => {
    const { commentId } = await answerChatQuestion(businessDeps(), input)
    const target = `${input.repository}#${input.issueNumber}`
    return commentId === null
      ? `Answer recorded and continuation queued for ${target}. GitHub has not confirmed the comment. Retry only the same answer.`
      : `Answer recorded and posted to ${target}: https://github.com/${input.repository}/issues/${input.issueNumber}#issuecomment-${commentId}`
  })
  .build()

export const startIssueTool = tool('start_issue')
  .describe(
    'Start work by adding the factory label to an existing GitHub issue. Never use this to read an issue.',
  )
  .input(issueTarget)
  .execute(async ({ repository, issueNumber }) => {
    const name = await startIssue(workDeps(), repository, issueNumber)
    return `Added the factory label to ${name}#${issueNumber}.`
  })
  .build()

export const startJobTool = tool('start_job')
  .describe(
    'Open an issue in an enabled repository and start the factory on it. The text must stand alone and end with "Done when:" and a list of things that can be checked.',
  )
  .input(
    z.object({
      repository: z.string().max(200).describe('owner/name of an enabled repository'),
      title: z.string().min(3).max(200),
      body: z.string().min(10).max(9000),
    }),
  )
  .execute(async (input) => {
    const made = await createJob(workDeps(), { ...input, start: true })
    return `Opened ${made.url} and started the factory on it.`
  })
  .build()

export const createIssueTool = tool('create_issue')
  .describe(
    'Open an issue in an enabled repository without starting the factory on it: no `factory` label, so nothing runs until someone labels it. Use it when the owner asks only to open, create or file an issue; use start_job only when they ask for the factory to start on it.',
  )
  .input(
    z.object({
      repository: z.string().max(200).describe('owner/name of an enabled repository'),
      title: z.string().min(3).max(200),
      body: z.string().min(10).max(9000),
    }),
  )
  .execute(async (input) => {
    const made = await createJob(workDeps(), { ...input, start: false })
    return `Opened ${made.url} without the factory label.`
  })
  .build()
