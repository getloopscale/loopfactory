import { describe, expect, it } from 'vitest'

import { requiresOwnerApproval } from './owner-approval'

describe('explicit owner approval before integration (#1398)', () => {
  it.each([
    'After checks pass and the commit is pushed, hand the wording over to the owner for approval before merging the pull request.',
    'Wait for the owner to approve the wording after checks pass and before merging.',
    'Do not merge without explicit owner approval.',
    'Only merge after the owner approves.',
    'Only merge after checks pass and the owner approves.',
    'Do not merge until tests pass and the owner explicitly approves.',
    'Update README\nDo not merge without owner approval.',
    'Do not change the heading, but wait for owner approval before merging.',
    'Wait for owner approval before\nmerging.',
    'Only merge the pull request after the owner approves.',
    'Do not merge this until the owner approves.',
    'Draft a welcome note\n- Wait for owner approval before merging.',
    'Before merging, run checks and wait for owner approval.',
    'Draft a note, wait for owner approval before merging.',
    'Hand the wording over for owner approval after checks pass and before merging.',
    'Merge the PR only after explicit approval from the owner.',
    'Draft the welcome note and wait for the owner’s explicit approval before merging.',
    'After checks pass, please only merge once the owner explicitly approves.',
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
    'You do not need to wait for owner approval before merging.',
    'Document when to request owner approval before merging.',
    'Explain why owner approval is required before merging.',
    'You need not ask the owner to approve before merging.',
    'The guide says do not merge until the owner approves.',
    'Document the rule: do not merge until the owner approves.',
    'Explain when to hand the wording over to the owner for approval before merging.',
    'Should we wait for owner approval before merging?',
    'Explain how to run checks and request owner approval before merging.',
    'You do not need to run checks and wait for owner approval before merging.',
    'Only merge after owner approval is no longer required.',
    'Wait for owner approval before merging?',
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
