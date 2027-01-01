import { describe, expect, it } from 'vitest'

import { FACTORY_VALIDATOR_PREFIX, FACTORY_VALIDATORS, specOf } from './validators'

/** Strings a validator must leave alone: the factory's logs are full of them. */
const ORDINARY = [
  // A SHA-1 of a revision and a sha256.
  '637f528f7653d253719a190ddd073611fb290ad5',
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  // A UUID.
  '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  // Paths and a URL.
  '/home/node/work/src/server/trust/validators.ts',
  'src/server/panel/machine-keys.ts',
  'https://app.getloopscale.com/v1/trust/validators',
  // The prefixes alone, or with a short body.
  'lfk_',
  'lfk_short',
  'loopscale_live_',
  'ghs_short',
  'e2b_template',
  'sk-ant-api03-short',
  'sk-or-v1-0123',
  'sk-proj-x',
  // Ordinary words and identifiers.
  'the factory merged pull request #1963',
  'FACTORY_TRUST_DELETE_TOKEN',
]

const RE2_UNSUPPORTED = /\(\?=|\(\?!|\(\?<=|\(\?<!|\\[1-9]|\\k</

describe('FACTORY_VALIDATORS', () => {
  it('declares one validator per factory secret, each with the factory prefix', () => {
    const names = FACTORY_VALIDATORS.map((v) => v.name)
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) expect(name.startsWith(FACTORY_VALIDATOR_PREFIX)).toBe(true)
    expect(names).toEqual(
      expect.arrayContaining([
        'loopfactory-machine-key',
        'loopfactory-console-key',
        'loopfactory-github-installation-token',
        'loopfactory-e2b-key',
        'loopfactory-anthropic-key',
        'loopfactory-openrouter-key',
        'loopfactory-openai-key',
      ]),
    )
  })

  it('writes every pattern for RE2: no backreference, no lookaround', () => {
    for (const { name, pattern } of FACTORY_VALIDATORS) {
      expect(RE2_UNSUPPORTED.test(pattern), name).toBe(false)
      expect(() => new RegExp(pattern), name).not.toThrow()
    }
  })

  it('sends a regex-match spec that replaces a match with the name, without its sample (#2018)', () => {
    for (const validator of FACTORY_VALIDATORS) {
      expect(specOf(validator)).toEqual({
        name: validator.name,
        spec: {
          kind: 'regex-match',
          pattern: validator.pattern,
          action: 'modify',
          replacement: `[${validator.name}]`,
        },
      })
    }
    const machineKey = FACTORY_VALIDATORS.find((v) => v.name === 'loopfactory-machine-key')
    expect(machineKey && specOf(machineKey).spec.replacement).toBe('[loopfactory-machine-key]')
  })

  for (const validator of FACTORY_VALIDATORS) {
    it(`${validator.name} matches a fake secret of its kind and no ordinary string`, () => {
      const pattern = new RegExp(validator.pattern)
      const sample = validator.sample()
      expect(pattern.test(sample)).toBe(true)
      expect(pattern.test(`token=${sample} in a log line`)).toBe(true)
      for (const ordinary of ORDINARY) expect(pattern.test(ordinary), ordinary).toBe(false)
    })
  }
})
