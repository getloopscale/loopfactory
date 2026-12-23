import { describe, expect, it } from 'vitest'

import { requiresOwnerApproval } from './owner-approval'

describe('explicit owner approval before integration (#1398)', () => {
  it.each([
    'After checks pass and the commit is pushed, hand the wording over to the owner for approval before merging the pull request.',
    'Wait for the owner to approve the wording after checks pass and before merging.',
    'Do not merge until the owner approves.',
    'Do not merge until the owner explicitly approves.',
    'Request owner approval after checks pass and before merging.',
    'Before merging, wait for owner approval.',
    'Owner approval is required before integration.',
    "Don't merge without the owner's approval.",
  ])('holds work for %s', (instruction) => {
    expect(requiresOwnerApproval({ title: 'Write a welcome note', body: instruction })).toBe(true)
    expect(requiresOwnerApproval({ title: instruction, body: '' })).toBe(true)
  })

  it.each([
    'Write a draft welcome message.',
    'Request reviewer approval before merging.',
    'Describe the owner approval process before merging.',
    'Document how to request owner approval before merging.',
    'There is no need to wait for owner approval before merging.',
    'Do not obtain owner approval before merging.',
    'Do not wait for owner approval before merging.',
    'No owner approval is required before merging.',
    'Owner approval is not required before merging.',
    'Ask for owner approval before publishing the release.',
    'Write “Do not merge until the owner approves.” in the README.',
    '> Wait for owner approval before merging.',
    'Example:\n```json\n{"request":"Do not merge until the owner approves."}\n```',
    'Example:\n~~~\nDo not merge until the owner approves.\n~~~',
  ])('does not hold work for %s', (body) => {
    expect(requiresOwnerApproval({ title: 'Update README', body })).toBe(false)
  })
})
