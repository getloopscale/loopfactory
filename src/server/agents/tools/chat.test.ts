import { beforeEach, describe, expect, it, vi } from 'vitest'

const board = vi.hoisted(() => ({
  answerRequest: vi.fn(),
  where: vi.fn(),
  readChatIssue: vi.fn(),
  answerChatQuestion: vi.fn(),
}))
vi.mock('../../panel/business-board', () => board)
const work = vi.hoisted(() => ({ createJob: vi.fn() }))
vi.mock('../../panel/work', () => work)
vi.mock('../../panel/deps', () => ({
  workDeps: () => ({ deps: true }),
  actionDeps: () => ({}),
  businessDeps: () => ({
    board: true,
    db: { select: () => ({ from: () => ({ where: board.where }) }) },
  }),
}))
vi.mock('../../db', () => ({ getDb: () => ({}) }))

import {
  answerIssueTool,
  readIssueTool,
  answerQuestionTool,
  createIssueTool,
  startJobTool,
} from './chat'

const run = async (t: unknown, input: unknown) =>
  String(await (t as { handler: (i: unknown) => Promise<unknown> }).handler(input))

const input = {
  repository: 'getloopscale/factory-sandbox',
  title: 'Add a greeting file',
  body: 'Add hello.txt.\n\nDone when:\n- hello.txt exists',
}
const url = 'https://github.com/getloopscale/factory-sandbox/issues/42'

beforeEach(() => {
  vi.resetAllMocks()
  work.createJob.mockResolvedValue({ repository: input.repository, number: 42, url })
})

describe('GitHub questions in owner chat', () => {
  const target = { repository: input.repository, issueNumber: 88 }
  const reply = { ...target, questionId: 4, answer: 'Hello!' }

  it('returns the issue and comments even without a task', async () => {
    const result = { issue: { state: 'closed' }, comments: [{ body: 'Released' }], task: null }
    board.readChatIssue.mockResolvedValue(result)
    expect(JSON.parse(await run(readIssueTool, target))).toEqual(result)
    expect(board.readChatIssue).toHaveBeenCalledWith(
      expect.objectContaining({ board: true }),
      target,
    )
  })

  it('links the confirmed answer on the selected issue', async () => {
    board.answerChatQuestion.mockResolvedValue({ commentId: '123' })
    expect(await run(answerQuestionTool, reply)).toContain('/issues/88#issuecomment-123')
    expect(board.answerChatQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ board: true }),
      reply,
    )
  })

  it('reports an unconfirmed comment separately from an accepted answer', async () => {
    board.answerChatQuestion.mockResolvedValue({ commentId: null })
    const result = await run(answerQuestionTool, reply)
    expect(result).toContain('Answer recorded')
    expect(result).toContain('not confirmed')
    expect(result).not.toContain('#issuecomment-')
    board.answerChatQuestion.mockRejectedValue(new Error('no longer waiting'))
    await expect(run(answerQuestionTool, reply)).rejects.toThrow('no longer waiting')
  })
})

describe('the tools of the chat that open an issue', () => {
  it('opens an issue without starting the factory, and answers its address', async () => {
    const out = await run(createIssueTool, input)
    expect(work.createJob).toHaveBeenCalledWith({ deps: true }, { ...input, start: false })
    expect(out).toContain(`Opened ${url} without the factory label.`)
  })

  it('still starts the factory when asked to start', async () => {
    const out = await run(startJobTool, input)
    expect(work.createJob).toHaveBeenCalledWith({ deps: true }, { ...input, start: true })
    expect(out).toContain(`Opened ${url} and started the factory on it.`)
  })

  it('claims nothing when the issue could not be opened', async () => {
    work.createJob.mockRejectedValue(new Error('the repository is not enabled'))
    await expect(run(createIssueTool, input)).rejects.toThrow('not enabled')
  })
})

describe('answering an existing issue', () => {
  const reply = {
    repository: input.repository,
    issueNumber: 77,
    taskId: 114,
    questionId: 8,
    answer: 'Use "Welcome, curious builders!" in welcome-message.txt followed by a newline.',
  }

  it('passes the approved answer and target to the owner answer workflow without creating work', async () => {
    board.answerRequest.mockResolvedValue({ commentId: '123' })
    expect(await run(answerIssueTool, reply)).toContain(
      'Posted the answer as a comment on getloopscale/factory-sandbox#77',
    )
    expect(board.answerRequest).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'owner', role: 'owner', actor: 'owner:chat' },
      114,
      8,
      reply.answer,
      { repository: input.repository, issueNumber: 77 },
    )
    expect(work.createJob).not.toHaveBeenCalled()
  })

  it('distinguishes a saved answer from a confirmed GitHub comment', async () => {
    board.answerRequest.mockResolvedValue({ commentId: null })
    const result = await run(answerIssueTool, reply)
    expect(result).toContain('Answer saved')
    expect(result).toContain('was not confirmed')
    expect(work.createJob).not.toHaveBeenCalled()
  })

  it.each([
    ['another repository', { repository: 'other/repo' }, /approved issue/],
    ['another issue', { issueNumber: 78 }, /approved issue/],
    ['another task', { taskId: 115 }, /not waiting/],
    ['a previously saved answer', {}, /already answered/],
  ] as const)('refuses %s before posting', async (_, changes, reason) => {
    const actual = await vi.importActual<typeof import('../../panel/business-board')>(
      '../../panel/business-board',
    )
    board.answerRequest.mockImplementation(actual.answerRequest)
    board.where
      .mockResolvedValueOnce([
        { id: 114, repository: input.repository, issueNumber: 77, source: 'github' },
      ])
      .mockResolvedValueOnce([{ id: 8, taskId: 114, answer: 'Earlier answer' }])
      .mockResolvedValueOnce([{ commentId: null }])
    await expect(run(answerIssueTool, { ...reply, ...changes })).rejects.toThrow(reason)
    expect(work.createJob).not.toHaveBeenCalled()
  })
})
