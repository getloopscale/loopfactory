import { describe, expect, it } from 'vitest'

import { FakeGithub } from '../../test/fake-github'

import { mergeQueueHold, mergeQueueRefusal } from './merge-queue'

describe('mergeQueueRefusal', () => {
  it('refuses a branch whose rulesets require a merge queue, naming the queue and what to do', async () => {
    const api = new FakeGithub()
    api.repo('o/r').prepare().mergeQueues.set('develop', 'REBASE')
    const why = await mergeQueueRefusal(api, 'o/r', 't', 'develop')
    expect(why).toContain('develop of o/r merges through a merge queue (rebase)')
    expect(why).toContain('never turns on auto-merge or merges there itself')
    expect(why).toContain('Merge the pull request through the queue')
  })

  it('lets the factory merge into a branch with no merge queue', async () => {
    const api = new FakeGithub()
    api.repo('o/r').prepare().mergeQueues.set('develop', 'REBASE')
    expect(await mergeQueueRefusal(api, 'o/r', 't', 'workspace')).toBeUndefined()
  })

  it('throws when the rules cannot be read, rather than merging past a queue it did not see', async () => {
    const api = {
      mergeQueue: () => Promise.reject(new Error('GitHub answered 403 reading the rules')),
    }
    await expect(mergeQueueRefusal(api, 'o/r', 't', 'develop')).rejects.toThrow('403')
  })
})

describe('mergeQueueHold', () => {
  const url = 'https://github.com/o/r/pull/12'

  it('holds a pull request in the merge queue, saying why a push would hurt it', async () => {
    const api = new FakeGithub()
    api.repo('o/r').prepare().mergeQueued.add(12)
    const why = await mergeQueueHold(api, 'o/r', 't', 12, url)
    expect(why).toContain(`${url} is in the merge queue`)
    expect(why).toContain('take it out of the queue')
    expect(why).toContain('until GitHub merges it or the queue drops it')
  })

  it('lets the factory push to a pull request out of the queue', async () => {
    const api = new FakeGithub()
    api.repo('o/r').prepare().mergeQueued.add(13)
    expect(await mergeQueueHold(api, 'o/r', 't', 12, url)).toBeUndefined()
  })

  it('throws when GitHub does not say, rather than pushing past the queue', async () => {
    const api = { pullRequestInMergeQueue: () => Promise.reject(new Error('GitHub answered 502')) }
    await expect(mergeQueueHold(api, 'o/r', 't', 12, url)).rejects.toThrow('502')
  })
})
