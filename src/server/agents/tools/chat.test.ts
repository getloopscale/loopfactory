import { beforeEach, describe, expect, it, vi } from 'vitest'

const board = vi.hoisted(() => ({ readChatIssue: vi.fn(), answerChatQuestion: vi.fn() }))
vi.mock('../../panel/business-board', () => board)
const work = vi.hoisted(() => ({ createJob: vi.fn() }))
vi.mock('../../panel/work', () => work)
vi.mock('../../panel/deps', () => ({
  businessDeps: () => ({ board: true }),
  workDeps: () => ({ deps: true }),
  actionDeps: () => ({}),
}))
vi.mock('../../db', () => ({ getDb: () => ({}) }))

import { readIssueTool, answerQuestionTool, createIssueTool, startJobTool } from './chat'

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
    expect(board.readChatIssue).toHaveBeenCalledWith({ board: true }, target)
  })

  it('links the confirmed answer on the selected issue', async () => {
    board.answerChatQuestion.mockResolvedValue({ commentId: '123' })
    expect(await run(answerQuestionTool, reply)).toContain('/issues/88#issuecomment-123')
    expect(board.answerChatQuestion).toHaveBeenCalledWith({ board: true }, reply)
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
