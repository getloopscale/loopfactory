import { it, expect } from 'vitest'
import { decideDeploy, unitName, type Candidate } from './decide'
const version = (n: number, over: Partial<Candidate> = {}): Candidate => ({
  tag: 'v1.0.' + n,
  commit: String(n),
  gate: 'gate_passed',
  holdsServed: true,
  attempted: false,
  ...over,
})
const decide = (...releases: Candidate[]) => decideDeploy({ mode: 'auto', served: '0', releases })
it('takes the newest passed descendant ahead of pending and divergent versions', () => {
  expect(
    decide(
      version(5, { gate: undefined }),
      version(4, { holdsServed: false }),
      version(3),
      version(2),
    ),
  ).toMatchObject({ action: 'deploy', commit: '3' })
})
it('gates the oldest pending descendant without repeating failed gates or attempted deploys', () => {
  expect(
    decide(
      version(4, { gate: undefined }),
      version(3, { gate: undefined }),
      version(2, { gate: 'gate_failed' }),
      version(1, { attempted: true }),
      version(0),
    ),
  ).toMatchObject({ action: 'gate', commit: '3' })
})
it('never deploys the served commit, a divergent release or a rollback', () => {
  expect(decide(version(0)).action).toBe('none')
  expect(decide(version(1, { holdsServed: false })).action).toBe('blocked')
  expect(decide(version(2, { attempted: true })).action).toBe('blocked')
})
it('names the unit after the tag, with only what a unit name may hold', () => {
  expect(unitName('release/v1')).toBe('aifactory-self-deploy-release_v1')
})
