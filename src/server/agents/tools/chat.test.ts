import { beforeEach, describe, expect, it, vi } from 'vitest'

const work = vi.hoisted(() => ({ createJob: vi.fn() }))
vi.mock('../../panel/work', () => work)
vi.mock('../../panel/deps', () => ({ workDeps: () => ({ deps: true }), actionDeps: () => ({}) }))
vi.mock('../../db', () => ({ getDb: () => ({}) }))

import { createIssueTool, startJobTool } from './chat'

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
