import { beforeEach, describe, expect, it, vi } from 'vitest'

const work = vi.hoisted(() => ({
  createJob: vi.fn(),
  startIssue: vi.fn(),
  enabledRepository: vi.fn(),
}))
const github = vi.hoisted(() => ({
  installationToken: vi.fn(),
  fetchIssue: vi.fn(),
  listIssueComments: vi.fn(),
}))
const deps = { github }
vi.mock('../../github/issues', () => ({ fetchIssue: github.fetchIssue }))
vi.mock('../../github/pulls', () => ({ createGithubApi: () => github }))
vi.mock('../../panel/work', () => work)
vi.mock('../../panel/deps', () => ({ workDeps: () => deps, actionDeps: () => ({}) }))
vi.mock('../../db', () => ({ getDb: () => ({}) }))

import { createIssueTool, issueDetailTool, startJobTool } from './chat'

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

describe('the tools of the chat that open an issue', () => {
  it('opens an issue without starting the factory, and answers its address', async () => {
    const out = await run(createIssueTool, input)
    expect(work.createJob).toHaveBeenCalledWith(deps, { ...input, start: false })
    expect(out).toContain(`Opened ${url} without the factory label.`)
  })

  it('still starts the factory when asked to start', async () => {
    const out = await run(startJobTool, input)
    expect(work.createJob).toHaveBeenCalledWith(deps, { ...input, start: true })
    expect(out).toContain(`Opened ${url} and started the factory on it.`)
  })

  it('claims nothing when the issue could not be opened', async () => {
    work.createJob.mockRejectedValue(new Error('the repository is not enabled'))
    await expect(run(createIssueTool, input)).rejects.toThrow('not enabled')
  })
})

describe('issue_detail', () => {
  const request = { repository: 'GetLoopScale/factory-sandbox', issueNumber: 60 }
  const repo = input.repository

  beforeEach(() => {
    work.enabledRepository.mockResolvedValue({ fullName: repo })
    github.installationToken.mockResolvedValue({ token: 'scoped' })
    github.fetchIssue.mockResolvedValue({ title: 'Greeting', body: 'Say hello', labels: ['bug'] })
    github.listIssueComments.mockResolvedValue([{ author: 'sam', body: 'Hello!', id: '1' }])
  })

  it('reads an existing issue with its description, labels and comments', async () => {
    expect(JSON.parse(await run(issueDetailTool, request))).toEqual({
      repository: repo,
      issueNumber: 60,
      title: 'Greeting',
      body: 'Say hello',
      labels: ['bug'],
      comments: [{ author: 'sam', body: 'Hello!' }],
    })
    expect(work.enabledRepository).toHaveBeenCalledWith(deps, request.repository)
    expect(github.installationToken).toHaveBeenCalledWith(repo)
    expect(github.fetchIssue).toHaveBeenCalledWith(repo, 60, 'scoped')
    expect(github.listIssueComments).toHaveBeenCalledWith(repo, 'scoped', 60, new Date(0))
    expect(work.startIssue).not.toHaveBeenCalled()
    expect(work.createJob).not.toHaveBeenCalled()
  })

  it('preserves an empty description, labels and discussion', async () => {
    github.fetchIssue.mockResolvedValue({ title: 'Greeting', body: '', labels: [] })
    github.listIssueComments.mockResolvedValue([])
    expect(JSON.parse(await run(issueDetailTool, request))).toMatchObject({
      body: '',
      labels: [],
      comments: [],
    })
  })

  it('rejects a disabled repository before requesting access', async () => {
    work.enabledRepository.mockRejectedValue(new Error('not enabled'))
    await expect(run(issueDetailTool, request)).rejects.toThrow('not enabled')
    expect(github.installationToken).not.toHaveBeenCalled()
    expect(github.fetchIssue).not.toHaveBeenCalled()
    expect(github.listIssueComments).not.toHaveBeenCalled()
  })

  it.each(['fetchIssue', 'listIssueComments'] as const)(
    'reports a failed %s without starting work',
    async (read) => {
      github[read].mockRejectedValue(new Error('GitHub answered 403'))
      await expect(run(issueDetailTool, request)).rejects.toThrow('GitHub answered 403')
      expect(work.startIssue).not.toHaveBeenCalled()
      expect(work.createJob).not.toHaveBeenCalled()
    },
  )
})
