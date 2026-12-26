import { describe, expect, it } from 'vitest'

import { mergeDetailFromHandoff } from './merge-task'

const row = {
  issueNumber: 303,
  issueTitle: 'Add welcome  message\nto README',
  source: 'github',
  displayIdentifier: null,
  costUsd: 0.5,
}

describe('mergeDetailFromHandoff', () => {
  it('takes the branch and facts the handoff recorded, at the approved commit', () => {
    const change = { files: 1, lines: 2 }
    const risk = { level: 'low', reasons: [] }
    const detail = mergeDetailFromHandoff({
      row,
      sha: '2ae3d89',
      handoff: { branch: 'factory/303', attempts: 2, costUsd: 1.25, change, risk },
      reviewer: 'claude',
    })
    expect(detail).toMatchObject({
      branch: 'factory/303',
      sha: '2ae3d89',
      attempts: 2,
      costUsd: 1.25,
      reviewer: 'claude',
      title: 'Add welcome message to README (#303)',
      issueTitle: row.issueTitle,
      change,
      risk,
    })
    expect(detail.pullRequestBody).toContain('#303')
    expect(detail.pullRequestBody).toContain('2ae3d89')
  })

  it('falls back to the task branch, the task cost and a generic reviewer when the handoff kept none', () => {
    const detail = mergeDetailFromHandoff({ row, sha: 'abc', handoff: null, reviewer: undefined })
    expect(detail).toMatchObject({
      branch: 'factory/303',
      attempts: 1,
      costUsd: 0.5,
      reviewer: 'reviewer',
    })
    expect(detail).not.toHaveProperty('change')
    expect(detail).not.toHaveProperty('risk')
  })

  it('names a Linear item by its identifier', () => {
    const detail = mergeDetailFromHandoff({
      row: { ...row, source: 'linear', displayIdentifier: 'ENG-12' },
      sha: 'abc',
      handoff: {},
      reviewer: undefined,
    })
    expect(detail.title).toBe('Add welcome message to README (ENG-12)')
    expect(detail.pullRequestBody).toContain('ENG-12')
  })
})
