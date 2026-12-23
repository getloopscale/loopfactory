import { describe, expect, it } from 'vitest'

import { ownerApprovalDirectives, requiresOwnerApproval } from './owner-approval'

// Each physical line stands on its own, including after an arbitrary line break.
function checkWrapping(body: string) {
  if (body.includes('\n') || body.startsWith('>')) return
  for (const space of body.matchAll(/ /g)) {
    const wrapped = body.slice(0, space.index) + '\n' + body.slice(space.index + 1)
    expect(ownerApprovalDirectives({ title: '', body: wrapped }), wrapped).toEqual(
      wrapped.split('\n').flatMap((line) => ownerApprovalDirectives({ title: '', body: line })),
    )
  }
}

describe('explicit owner approval before integration (#1398)', () => {
  it('retains every mandatory line in order, including repeated requests and their scope', () => {
    const title = 'Wait for owner approval before merging.'
    const wording = 'Do not merge until the owner approves the wording.'
    const layout = 'Ask the owner to approve the layout before merging.'
    const body = [
      'Owner approval is waived for running tests.',
      wording,
      'Do not request owner approval before merging.',
      layout,
      wording,
      'Only merge after owner approval is waived.',
    ].join('\r\n')
    expect(ownerApprovalDirectives({ title, body })).toEqual([title, wording, layout, wording])
  })

  it.each([
    "Don't\nrequest owner approval before merging.",
    'Wait for owner approval before merging, but owner approval is waived for publishing.',
    'Owner approval is not required for tests. Do not merge until the owner approves.',
    'Only merge after owner approval is waived. Wait for owner approval before merging.',
    'The guide says\ndo not merge until the owner approves.',
    'Document how to\nhand the draft over for owner approval before merging.',
    'The example reads\nonly merge after the owner approves.',
    'Explain the rule:\ndo not merge until the owner approves.',
    'Do not ever\nwait for owner approval before merging.',
    'Explain when to\nrequest owner approval before merging.',
    'You do not need to\nwait for owner approval before merging.',
    'Wait for owner approval for README.md before merging.',
    'Hand README.md over for owner approval before merging.',
    'Update README.md and wait for owner approval before merging.',
    'Add a welcome note to the README and wait for owner approval before merging.',
    'Draft a welcome note and run tests, then wait for owner approval before merging.',
    'After checks pass and the changes are pushed, wait for owner approval before merging.',
    'Do not merge until approved by the owner.',
    'Before merging the pull request, wait for owner approval.',
    'Wait for owner approval for the wording before merging and leave the footer optional.',
    'Only merge once the PR is explicitly approved by the owner.',
    'Before merging this PR, ask the owner to approve the wording.',
    'Do not merge without owner approval of the draft and leave tests optional.',
    'Only merge with owner approval on the wording and keep the footer optional.',
    'Do not\nwait for owner approval before merging.',
    'You do not need to run checks and then\nwait for owner approval before merging.',
    'After checks pass and the commit is pushed, hand the wording over to the owner for approval before merging the pull request.',
    'Wait for the owner to approve the wording after checks pass and before merging.',
    'Document how to build and do not merge until the owner approves.',
    'You do not need to change the heading and do not merge until the owner approves.',
    'Do not merge until owner approval has been granted.',
    'Do not merge until the owner has approved the optional wording.',
    'You must not merge until the owner has approved.',
    'The owner must approve before merging.',
    'Only merge after the owner has approved the changes.',
    'Do not merge until the owner has approved and no more changes are needed.',
    'Update the README and tests\nDo not merge until the owner approves.',
    'Do not merge until the owner approves and you must not change the title.',
    'Do not merge without owner approval after checks pass.',
    'Add a note to the guide\nOnly merge after the owner approves.',
    'Revise the introduction\nWait for owner approval before merging.',
    'Wait for owner approval before merging and you need not change the title.',
    'Do not merge without owner approval once checks pass.',
    'Do not merge without owner approval when the build completes.',
    'Only merge with owner approval before release.',
    'Document the changes to the README and then wait for owner approval before merging.',
    'You do not need to edit tests and then you must wait for owner approval before merging.',
    'Explain how to run checks, then you must request owner approval before merging.',
    'Document the setup and then wait for owner approval before merging.',
    'Do not change the heading and do not merge until the owner approves.',
    'Do not merge until the owner has approved.',
    'Describe the setup and ask the owner to approve before merging.',
    'Do not change the title, then request owner approval before merging.',
    'Only merge when the owner has explicitly approved the wording.',
    'Do not merge until the owner has given explicit approval.',
    'Do not merge without explicit owner approval.',
    'Only merge after the owner approves.',
    'Only merge after checks pass and the owner approves.',
    'Do not merge until tests pass and the owner explicitly approves.',
    'Update README\nDo not merge without owner approval.',
    'Do not change the heading, but wait for owner approval before merging.',
    'Only merge the pull request after the owner approves.',
    'Do not merge this until the owner approves.',
    'Draft a welcome note\n- Wait for owner approval before merging.',
    'Before merging, run checks and wait for owner approval.',
    'Draft a note, wait for owner approval before merging.',
    'Hand the wording over for owner approval after checks pass and before merging.',
    'Merge the PR only after explicit approval from the owner.',
    'Draft the welcome note and wait for the owner’s explicit approval before merging.',
    'After checks pass, please only merge once the owner explicitly approves.',
    'Owner approval must be obtained before merging.',
    'Do not merge before the owner approves.',
    'Do not merge until the owner approves.',
    'Do not merge until the owner explicitly approves.',
    'Request owner approval after checks pass and before merging.',
    'Before merging, wait for owner approval.',
    'Owner approval is required before integration.',
    "Don't merge without the owner's approval.",
  ])('holds work for %s', (instruction) => {
    expect(requiresOwnerApproval({ title: 'Write a welcome note', body: instruction })).toBe(true)
    expect(requiresOwnerApproval({ title: instruction, body: '' })).toBe(true)
    expect(
      requiresOwnerApproval({ title: '', body: `Update the README and tests\n${instruction}` }),
    ).toBe(true)
    checkWrapping(instruction)
  })

  it.each([
    'Wait for owner approval before\nmerging.',
    'Explain the steps for running checks and then request owner approval before merging.',
    'You are not required to run checks and then wait for owner approval before merging.',
    'Document the steps to run checks and request owner approval before merging.',
    'Explain how to run checks and then request owner approval before merging.',
    'You do not need to run checks and then wait for owner approval before merging.',
    'Describe the process to run checks and then ask for owner approval before merging.',
    'You need not run tests, then request owner approval before merging.',
    'Explain how to run checks, and then wait for owner approval before merging.',
    'Document the steps to run checks and\nthen request owner approval before merging.',
    'Update the README to say that contributors must run tests and wait for owner approval before merging.',
    'Only merge after owner approval is no longer necessary.',
    'Explain how to tell contributors to run tests and do not merge until the owner approves.',
    'Only merge after owner approval for README.md is waived.',
    'Only merge after owner approval for wording and layout is waived.',
    'Before merging the pull request, wait for owner approval to be waived.',
    'Wait for owner approval for README.md before release. Run tests before merging.',
    'Write a guide explaining how to run tests and ask for owner approval before merging.',
    'Add instructions for contributors to run tests and do not merge until the owner approves.',
    'Update the README to explain that you must run tests and then you must wait for owner approval before merging.',
    'Only merge once owner approval for this PR is not necessary.',
    'Only merge after owner approval has been made optional.',
    'Wait for owner approval to be made optional before merging.',
    'Only merge after owner approval has been waived.',
    'Only merge after owner approval for this PR has been waived.',
    'You should not run checks and request owner approval before merging.',
    'Only merge once owner approval is waived.',
    'Only merge after the owner has approved a waiver of owner approval.',
    'Wait for owner approval to be waived before merging.',
    'Do not merge until owner approval has been bypassed.',
    'Only merge when owner approval is optional.',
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
    'Only merge after owner approval for the wording is no longer required.',
    'Do not merge until owner approval is optional.',
    'Only merge when owner approval is no longer needed.',
    'Do not require owner approval before merging.',
    'The instructions describe how to wait for owner approval before merging.',
    'Wait for owner approval before release. Run tests before merging.',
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
    checkWrapping(body)
  })
})
