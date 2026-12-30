import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const board = vi.hoisted(() => ({
  answerRequest: vi.fn(),
  readChatIssue: vi.fn(),
  answerChatQuestion: vi.fn(),
}))
vi.mock('../panel/business-board', () => board)
const work = vi.hoisted(() => ({
  createJob: vi.fn(),
  startIssue: vi.fn(),
  enabledRepository: vi.fn(),
}))
vi.mock('../panel/work', () => work)
vi.mock('../panel/deps', () => ({
  workDeps: () => ({}),
  actionDeps: () => ({}),
  businessDeps: () => ({}),
}))
vi.mock('../db', () => ({ getDb: () => ({}) }))

import { chatActRefusal } from '../panel/chat-access'

import { ACTING_TOOLS, CHAT_SPEC, chatSpecFor } from './chat-agent'

const ALLOWED = 'getloopscale/factory-sandbox'
const OTHER = 'getloopscale/loopfactory'

const OWNER = { id: 'owner', role: 'owner' }
const key = (scope: string) => ({
  id: 'key:4',
  role: 'machine',
  actor: 'key:round',
  machine: { id: 4, name: 'round', scope },
})
const RELEASE_CHECK = key('release_check')

const call = (subject: unknown, tool: string, input: unknown) =>
  chatSpecFor(subject as never).tools[tool].handler(input as Record<string, unknown>)

const issue = (repository: string) => ({
  repository,
  title: 'Add a divide function to the calculator',
  body: 'Add divide(a, b).\n\nDone when:\n- divide(6, 3) returns 2',
})
const question = (repository: string) => ({
  repository,
  issueNumber: 12,
  questionId: 3,
  answer: 'Yes',
})

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('FACTORY_RELEASE_CHECK_REPOSITORIES', ` ${ALLOWED} , getloopscale/other-sandbox`)
  work.createJob.mockResolvedValue({ url: `https://github.com/${ALLOWED}/issues/42` })
  work.startIssue.mockResolvedValue(ALLOWED)
  board.answerChatQuestion.mockResolvedValue({ commentId: '9' })
  board.answerRequest.mockResolvedValue({ commentId: '9' })
})
afterEach(() => vi.unstubAllEnvs())

describe('a release check key in the chat (#1815)', () => {
  it('creates an issue in a repository of FACTORY_RELEASE_CHECK_REPOSITORIES', async () => {
    expect(await call(RELEASE_CHECK, 'create_issue', issue(ALLOWED))).toContain('/issues/42')
    expect(work.createJob).toHaveBeenCalledWith({}, { ...issue(ALLOWED), start: false })
  })

  it('compares the repository without regard to case', async () => {
    await call(RELEASE_CHECK, 'create_issue', issue('GetLoopScale/Factory-Sandbox'))
    expect(work.createJob).toHaveBeenCalledTimes(1)
  })

  it('is refused the same request on another repository, naming its scope and that repository', async () => {
    await expect(call(RELEASE_CHECK, 'create_issue', issue(OTHER))).rejects.toThrow(
      /the key round has the scope release_check.*not on the repository getloopscale\/loopfactory/,
    )
    expect(work.createJob).not.toHaveBeenCalled()
  })

  it('labels an issue factory and opens one started, on its repositories only', async () => {
    await call(RELEASE_CHECK, 'start_issue', { repository: ALLOWED, issueNumber: 12 })
    await call(RELEASE_CHECK, 'start_job', issue(ALLOWED))
    expect(work.startIssue).toHaveBeenCalledTimes(1)
    expect(work.createJob).toHaveBeenCalledWith({}, { ...issue(ALLOWED), start: true })
    await expect(
      call(RELEASE_CHECK, 'start_issue', { repository: OTHER, issueNumber: 12 }),
    ).rejects.toThrow(/release_check.*getloopscale\/loopfactory/)
    await expect(call(RELEASE_CHECK, 'start_job', issue(OTHER))).rejects.toThrow(
      /release_check.*getloopscale\/loopfactory/,
    )
    expect(work.startIssue).toHaveBeenCalledTimes(1)
    expect(work.createJob).toHaveBeenCalledTimes(1)
  })

  it('answers a question on a task of its repositories, and is refused for a task of another', async () => {
    await call(RELEASE_CHECK, 'answer_question', question(ALLOWED))
    expect(board.answerChatQuestion).toHaveBeenCalledTimes(1)
    await expect(call(RELEASE_CHECK, 'answer_question', question(OTHER))).rejects.toThrow(
      /the key round has the scope release_check.*the repository getloopscale\/loopfactory/,
    )
    expect(board.answerChatQuestion).toHaveBeenCalledTimes(1)
  })

  it('is refused every other act, even on its own repositories', async () => {
    const others: [string, unknown][] = [
      ['retry_task', { id: 7 }],
      ['request_changes', { id: 7, note: 'change it' }],
      [
        'answer_issue',
        { repository: ALLOWED, issueNumber: 12, taskId: 7, questionId: 3, answer: 'Yes' },
      ],
    ]
    for (const [tool, input] of others)
      await expect(call(RELEASE_CHECK, tool, input)).rejects.toThrow(
        new RegExp(`scope release_check, which may not use ${tool}`),
      )
    expect(board.answerRequest).not.toHaveBeenCalled()
  })

  it('acts on nothing when the list of repositories is empty', async () => {
    vi.stubEnv('FACTORY_RELEASE_CHECK_REPOSITORIES', '')
    await expect(call(RELEASE_CHECK, 'create_issue', issue(ALLOWED))).rejects.toThrow(
      /may act only on no repository/,
    )
    expect(work.createJob).not.toHaveBeenCalled()
  })
})

describe('everyone else in the chat (#1815)', () => {
  it('leaves the owner signed in unchanged: any repository, any act', async () => {
    await call(OWNER, 'create_issue', issue(OTHER))
    expect(work.createJob).toHaveBeenCalledWith({}, { ...issue(OTHER), start: false })
    await call(OWNER, 'answer_question', question(OTHER))
    await call(OWNER, 'answer_issue', {
      repository: OTHER,
      issueNumber: 12,
      taskId: 7,
      questionId: 3,
      answer: 'Yes',
    })
    expect(board.answerChatQuestion).toHaveBeenCalledTimes(1)
    expect(board.answerRequest).toHaveBeenCalledTimes(1)
  })

  it('refuses every other scope, a person and nobody, before any act', async () => {
    for (const subject of [key('operator'), key('self_deploy_gate')])
      await expect(call(subject, 'create_issue', issue(ALLOWED))).rejects.toThrow(
        new RegExp(`scope ${subject.machine.scope}, which may not use create_issue`),
      )
    for (const subject of [{ id: 'person:7', role: 'pm' }, null])
      await expect(call(subject, 'create_issue', issue(ALLOWED))).rejects.toThrow(
        /only the owner may make changes through the chat/,
      )
    expect(work.createJob).not.toHaveBeenCalled()
  })

  it('checks every acting tool, and leaves the reading ones as they are', () => {
    const spec = chatSpecFor(RELEASE_CHECK as never)
    for (const name of Object.keys(CHAT_SPEC.tools)) {
      if (ACTING_TOOLS.includes(name)) expect(spec.tools[name]).not.toBe(CHAT_SPEC.tools[name])
      else expect(spec.tools[name]).toBe(CHAT_SPEC.tools[name])
    }
    expect(spec.asks).toEqual(CHAT_SPEC.asks)
  })

  it('names the scope and the repository in each refusal of a key', () => {
    expect(chatActRefusal(RELEASE_CHECK, 'create_issue', issue(OTHER))).toBe(
      `the key round has the scope release_check, which may act only on ${ALLOWED}, getloopscale/other-sandbox (FACTORY_RELEASE_CHECK_REPOSITORIES), not on the repository ${OTHER}`,
    )
  })
})

describe('the agent served at /api/agents/chat (#1815)', () => {
  it('is built for each turn with the subject the turn is made as', async () => {
    const { resolveAgentModule } = await import('loopzero-agents')
    const { chatAgent } = await import('./chat-agent')
    const served = (await resolveAgentModule(
      { default: chatAgent('openrouter/test-model') },
      { subject: async () => RELEASE_CHECK },
    )) as { default: { tools: { name: string; handler: (i: unknown) => Promise<unknown> }[] } }
    const tools = served.default.tools
    const create = tools.find((t) => t.name === 'create_issue')
    expect(create).toBeDefined()
    await expect(create?.handler(issue(OTHER))).rejects.toThrow(/scope release_check/)
    expect(work.createJob).not.toHaveBeenCalled()
  })
})
