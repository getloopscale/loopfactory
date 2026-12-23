import { describe, expect, it } from 'vitest'

import { namesIn, PROTECTED_SOURCES, protectedNames } from './protected-names'

describe('the names a protected source declares', () => {
  const source = [
    'export const parseSecurityVerdict = (answer: string) => answer',
    'export function repeatedFindings() {}',
    "const mode = modeFromEnv(env, 'FACTORY_TEST_PROOF_MODE')",
    'export class Run {',
    '  private securityRequired = false',
    '  private async secured(sha: string) {',
    '    const local = 1',
    '  }',
    '  constructor() {}',
    '}',
    'function result() {}',
  ].join('\n')

  it('are its declarations, the members of its classes and the settings it reads', () => {
    const { identifiers, qualified } = namesIn(source)
    expect(identifiers).toEqual(
      expect.arrayContaining([
        'parseSecurityVerdict',
        'repeatedFindings',
        'FACTORY_TEST_PROOF_MODE',
        'securityRequired',
      ]),
    )
    expect(qualified).toEqual(['Run.securityRequired', 'Run.secured'])
  })

  it('leave out plain words, which prose uses by chance', () => {
    const { identifiers } = namesIn(source)
    expect(identifiers).not.toContain('secured')
    expect(identifiers).not.toContain('result')
    expect(identifiers).not.toContain('local')
  })
})

describe('the protected sources', () => {
  it('cover the quality gates, the evaluation check and the security review', () => {
    for (const path of [
      'src/server/factory/run.ts',
      'src/server/factory/test-proof.ts',
      'src/server/evals/check-receipt.ts',
      'src/server/factory/security-review.ts',
      'src/server/coordinator/security-judge.ts',
    ]) {
      expect(PROTECTED_SOURCES).toContain(path)
    }
  })

  it('are read from the checkout, and are unknown where they cannot be read', () => {
    const names = protectedNames()
    expect(names.ok).toBe(true)
    if (names.ok) {
      expect(names.qualified.has('run.secured')).toBe(true)
      expect(names.identifiers.has('completepass')).toBe(true)
    }
    expect(protectedNames('/nonexistent-root').ok).toBe(false)
  })
})
