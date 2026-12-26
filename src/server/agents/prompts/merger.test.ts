import { describe, expect, it } from 'vitest'

import { mergerPrompt } from './merger'

const input = {
  repo: 'getloopscale/loop-cli',
  issueNumber: 111,
  title: 'Add a flag',
  body: 'The body.',
  branch: 'factory/111',
  integration: 'develop',
  workSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  files: ['CHANGELOG.md'],
}

describe('mergerPrompt', () => {
  it('asks for a merge of the integration branch by default', () => {
    const prompt = mergerPrompt(input)
    expect(prompt).toContain(`The merge of develop at ${'b'.repeat(40)} into ${'a'.repeat(40)}`)
    expect(prompt).toContain('- CHANGELOG.md')
  })

  it('asks, for a rebase (#1611), to resolve the commit git stopped on and to leave the rebase to the factory', () => {
    const commit = 'c'.repeat(40)
    const prompt = mergerPrompt({ ...input, rebase: { commit } })
    expect(prompt).toContain(`onto develop at ${'b'.repeat(40)}`)
    expect(prompt).toContain(`stopped replaying the work commit ${commit}`)
    expect(prompt).toContain('- CHANGELOG.md')
    expect(prompt).toContain('git rebase --continue')
    expect(prompt).not.toContain('The merge of develop')
  })
})
