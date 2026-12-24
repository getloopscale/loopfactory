import { Template } from 'e2b'
import { afterEach, expect, it, vi } from 'vitest'

import { E2B_TEMPLATE, E2B_BROWSER_TEMPLATE, E2B_TEMPLATE_RESOURCES } from './e2b-template'
import { prepareTemplates } from './e2b-template-build'

// The SDK proxy caches bound methods, so replacing them between tests has no effect.
vi.mock('e2b', async (original) => {
  const sdk = await original<typeof import('e2b')>()
  return {
    ...sdk,
    Template: Object.assign(() => sdk.Template(), { getTags: vi.fn(), build: vi.fn() }),
  }
})
afterEach(() => vi.resetAllMocks())

it('builds and verifies both missing tags on the candidate account and reuses existing tags', async () => {
  const tags = new Map<string, string>()
  vi.mocked(Template.getTags).mockImplementation(async (name, options) => {
    expect(options?.apiKey).toBe('candidate')
    return (tags.has(name) ? [{ tag: tags.get(name) }] : []) as Awaited<
      ReturnType<typeof Template.getTags>
    >
  })
  const build = vi.mocked(Template.build).mockImplementation(async (...args: unknown[]) => {
    const [name, tag] = String(args[1]).split(':')
    expect(args[2]).toMatchObject({ ...E2B_TEMPLATE_RESOURCES, apiKey: 'candidate' })
    tags.set(name, tag)
    return {} as Awaited<ReturnType<typeof Template.build>>
  })
  const progress = vi.fn(async () => {})
  await prepareTemplates('candidate', progress)
  expect(progress.mock.calls).toEqual([['default'], ['browser']])
  expect(build.mock.calls.map((args) => args[1])).toEqual([E2B_TEMPLATE, E2B_BROWSER_TEMPLATE])
  await prepareTemplates('candidate', progress)
  expect(build).toHaveBeenCalledTimes(2)
})

it('does not assume a forbidden alias is usable', async () => {
  vi.mocked(Template.getTags).mockRejectedValue({ statusCode: 403 })
  await expect(prepareTemplates('candidate', async () => {})).rejects.toMatchObject({
    statusCode: 403,
  })
})

it('refuses activation if the standard tag disappears during the browser build', async () => {
  let browserReady = false
  vi.mocked(Template.getTags).mockImplementation(async (name) => {
    const tag = browserReady ? E2B_BROWSER_TEMPLATE : E2B_TEMPLATE
    return (name === tag.split(':')[0] ? [{ tag: tag.split(':')[1] }] : []) as Awaited<
      ReturnType<typeof Template.getTags>
    >
  })
  vi.mocked(Template.build).mockImplementation(async () => {
    browserReady = true
    return {} as Awaited<ReturnType<typeof Template.build>>
  })
  await expect(prepareTemplates('candidate', async () => {})).rejects.toThrow(/tag unavailable/)
})
