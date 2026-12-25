import { expect, it } from 'vitest'
import { parseProposal, refusal } from './policy'
const proposal = {
  why: 'Project needs',
  evidence: { tasks: [1], findings: [] },
  mode: 'auto',
  change: { kind: 'costLimit', usd: 1 },
}
it.each(['addFix', 'replaceFix', 'removeFix'])('names %s even in a mixed proposal', (key) => {
  for (const value of [
    { ...proposal, [key]: 'bad' },
    { ...proposal, change: { kind: key } },
    { ...proposal, change: { ...proposal.change, [key]: 'bad' } },
  ])
    expect(() => parseProposal(value)).toThrow(key)
})
it('refuses unsupported fields and gate changes', () => {
  expect(() => parseProposal({ ...proposal, egress: ['other.com'] })).toThrow()
  for (const kind of ['widenEgress', 'loosenGate', 'disableReview'] as const)
    expect(refusal({ kind, detail: 'change' })).toBeTruthy()
  for (const kind of ['replaceCheck', 'removeCheck'] as const)
    expect(refusal({ kind, name: 'required' })).toBe('protectedCheck')
})
it('requires at least one supporting reference', () => {
  expect(() => parseProposal({ ...proposal, evidence: { tasks: [], findings: [] } })).toThrow(
    /evidence/i,
  )
})

it('rejects evidence IDs beyond the database integer range before lookup', () => {
  expect(() =>
    parseProposal({ ...proposal, evidence: { tasks: [2147483648], findings: [] } }),
  ).toThrow()
})
