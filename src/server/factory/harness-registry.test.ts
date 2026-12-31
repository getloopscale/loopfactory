import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { saveKey } from './provider-keys'
import { describe, expect, it } from 'vitest'

import {
  automaticReviewers,
  availableReviewer,
  canStart,
  harnessRegistry,
  pickHarness,
  plannerFor,
  plannerIsDefault,
  quotaSkip,
  reviewerFor,
  type HarnessRegistry,
} from './harness-registry'
import { optionsFor, type HarnessOptions } from './engine-models'
import type { CodingHarness } from './harness'

const env = { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'o' }

describe('pickHarness', () => {
  const registry = harnessRegistry(env)

  it('uses the default when the issue names no agent', () => {
    expect(pickHarness(registry, 'claude-code', ['bug', 'factory']).name).toBe('claude-code')
  })

  it('uses the agent a harness:<name> label asks for', () => {
    expect(pickHarness(registry, 'claude-code', ['factory', 'harness:codex']).name).toBe('codex')
    expect(pickHarness(registry, 'claude-code', ['Harness:Codex']).name).toBe('codex')
  })

  it('accepts the same label twice and refuses two different agents', () => {
    expect(pickHarness(registry, 'claude-code', ['harness:codex', 'harness:codex']).name).toBe(
      'codex',
    )
    expect(() =>
      pickHarness(registry, 'claude-code', ['harness:codex', 'harness:claude-code']),
    ).toThrow(/more than one harness/)
  })

  it('refuses an unknown agent and lists the known ones', () => {
    expect(() => pickHarness(registry, 'claude-code', ['harness:gemini'])).toThrow(
      /unknown agent "gemini" \(known: claude-code, codex, loopcode\)/,
    )
  })

  it('picks the reviewer from its own label, apart from the builder', () => {
    expect(
      pickHarness(registry, 'claude-code', ['harness:codex', 'reviewer:claude-code'], 'reviewer')
        .name,
    ).toBe('claude-code')
    expect(() =>
      pickHarness(registry, 'claude-code', ['reviewer:codex', 'reviewer:claude-code'], 'reviewer'),
    ).toThrow(/more than one reviewer/)
  })

  it('only needs the credential of the agent it builds', () => {
    const onlyClaude = harnessRegistry({ ANTHROPIC_API_KEY: 'k', FACTORY_CODEX_HOME: '/nope' })
    expect(pickHarness(onlyClaude, 'claude-code', []).name).toBe('claude-code')
    expect(() => pickHarness(onlyClaude, 'claude-code', ['harness:codex'])).toThrow(
      /OPENAI_API_KEY/,
    )
  })
})

describe('loopcode in the registry', () => {
  it('is built from the OpenRouter key, and can start only when the key is there', () => {
    const withKey = harnessRegistry({ OPENROUTER_API_KEY: 'sk-or-v1-x' })
    expect(pickHarness(withKey, 'claude-code', ['harness:loopcode']).name).toBe('loopcode')
    expect(canStart(withKey, 'loopcode')).toBe(true)
    expect(canStart(harnessRegistry({}), 'loopcode')).toBe(false)
  })
})

describe('what an agent is told about its model', () => {
  it('asks for the options of the agent that ends up chosen, not of the one that was the default', () => {
    const asked: string[] = []
    const registry = {
      'claude-code': () => ({ name: 'claude-code' }) as never,
      codex: () => ({ name: 'codex' }) as never,
    }
    const built: Record<string, unknown> = {}
    const spy = {
      'claude-code': (o?: unknown) => ((built['claude-code'] = o), registry['claude-code']()),
      codex: (o?: unknown) => ((built.codex = o), registry.codex()),
    }
    const optionsFor = (engine: string) => (
      asked.push(engine),
      engine === 'codex' ? { model: 'gpt-6.1-sol' } : { model: 'opus' }
    )

    pickHarness(spy, 'claude-code', [], 'harness', optionsFor)
    pickHarness(spy, 'claude-code', ['harness:codex'], 'harness', optionsFor)

    expect(asked).toEqual(['claude-code', 'codex'])
    expect(built).toEqual({ 'claude-code': { model: 'opus' }, codex: { model: 'gpt-6.1-sol' } })
  })

  it('builds the agent with no options when none are asked for', () => {
    let seen: unknown = 'untouched'
    pickHarness(
      { 'claude-code': (o) => ((seen = o), { name: 'claude-code' } as never) },
      'claude-code',
      [],
    )
    expect(seen).toBeUndefined()
  })
})

describe('plannerFor', () => {
  const registry = harnessRegistry(env)
  const ready = () => true
  const notReady = () => false

  it('is codex by default, when codex can start', () => {
    expect(plannerFor(registry, { builder: 'claude-code', labels: [], ready })?.name).toBe('codex')
  })

  it('is nothing when the default planner cannot start, so the builder plans', () => {
    expect(
      plannerFor(registry, { builder: 'claude-code', labels: [], ready: notReady }),
    ).toBeUndefined()
  })

  it('is nothing when the planner is the builder, so planning and building share a session', () => {
    expect(plannerFor(registry, { builder: 'codex', labels: [], ready })).toBeUndefined()
    expect(
      plannerFor(registry, {
        configured: 'claude-code',
        builder: 'claude-code',
        labels: [],
        ready,
      }),
    ).toBeUndefined()
  })

  it('takes the planner the owner configured over the default', () => {
    expect(
      plannerFor(registry, { configured: 'claude-code', builder: 'codex', labels: [], ready })
        ?.name,
    ).toBe('claude-code')
  })

  it('takes a planner:<name> label over the configuration', () => {
    expect(
      plannerFor(registry, {
        configured: 'codex',
        builder: 'codex',
        labels: ['planner:claude-code'],
        ready,
      })?.name,
    ).toBe('claude-code')
  })

  it('refuses a configured or labelled planner it does not know, instead of planning with another', () => {
    expect(() =>
      plannerFor(registry, { configured: 'gemini', builder: 'codex', labels: [], ready }),
    ).toThrow(/unknown agent "gemini"/)
    expect(() =>
      plannerFor(registry, { builder: 'codex', labels: ['planner:gemini'], ready }),
    ).toThrow(/unknown agent "gemini"/)
  })

  it('gives the chosen planner its own model and effort', () => {
    const planner = plannerFor(registry, {
      builder: 'claude-code',
      labels: [],
      ready,
      optionsFor: (engine) =>
        engine === 'codex' ? { model: 'gpt-6.1-terra', effort: 'high' } : undefined,
    })
    expect(planner).toMatchObject({ name: 'codex', model: 'gpt-6.1-terra', effort: 'high' })
  })

  describe("on the builder's engine (#1964)", () => {
    const built: { name: string; options?: HarnessOptions }[] = []
    const agent =
      (name: string) =>
      (options?: HarnessOptions): CodingHarness => {
        built.push({ name, options })
        return { name } as CodingHarness
      }
    const spy: HarnessRegistry = { 'claude-code': agent('claude-code'), codex: agent('codex') }
    const env = {
      FACTORY_MODEL_BUILDER: 'claude-code:opus',
      FACTORY_MODEL_PLANNER: 'claude-code:sonnet',
    }
    const plannerOptions = (engine: string) => optionsFor(env, 'planner', engine)

    it("starts the plan step's agent with the planner's model, not the builder's", () => {
      built.length = 0
      const planner = plannerFor(spy, {
        configured: 'claude-code',
        builder: 'claude-code',
        labels: [],
        ready,
        optionsFor: plannerOptions,
      })
      expect(planner?.name).toBe('claude-code')
      expect(built).toEqual([{ name: 'claude-code', options: { model: 'sonnet' } }])
    })

    it('does the same for a planner:<name> label that names the builder', () => {
      built.length = 0
      plannerFor(spy, {
        builder: 'claude-code',
        labels: ['planner:claude-code'],
        ready,
        optionsFor: plannerOptions,
      })
      expect(built).toEqual([{ name: 'claude-code', options: { model: 'sonnet' } }])
    })

    it('is nothing when the planner has no model or effort, so the builder plans as before', () => {
      built.length = 0
      expect(
        plannerFor(spy, {
          configured: 'claude-code',
          builder: 'claude-code',
          labels: [],
          ready,
          optionsFor: (engine) => optionsFor({}, 'planner', engine),
        }),
      ).toBeUndefined()
      expect(built).toEqual([])
    })
  })
})

describe('plannerIsDefault', () => {
  it('is the default only when neither a setting nor a label chose the planner', () => {
    expect(plannerIsDefault(undefined, [])).toBe(true)
    expect(plannerIsDefault('', ['factory'])).toBe(true)
    expect(plannerIsDefault('codex', [])).toBe(false)
    expect(plannerIsDefault(undefined, ['Planner:codex'])).toBe(false)
  })

  it('says which agent was passed over and until when', () => {
    expect(quotaSkip('codex', '2026-12-30T13:29:00.000Z')).toBe(
      'Skipped codex because its quota is exhausted until 2026-12-30T13:29:00.000Z.',
    )
  })
})

describe('reviewerFor', () => {
  const registry = harnessRegistry(env)
  const ready = () => true
  const onlyClaude = (name: string) => name === 'claude-code'

  it('does not construct a lower-priority reviewer until needed', () => {
    const builder = { ...registry.codex(), name: 'loopcode' }
    const candidates = automaticReviewers(registry, {
      builder: builder.name,
      labels: [],
      ready,
      optionsFor: (name) => {
        if (name === 'claude-code') throw new Error('unused reviewer')
        return undefined
      },
    })
    expect(availableReviewer(candidates, builder, new Map()).reviewer.name).toBe('codex')
  })

  it('skips a quota-blocked preferred reviewer in preference order', () => {
    const builder = { ...registry.codex(), name: 'loopcode' }
    const candidates = automaticReviewers(registry, { builder: builder.name, labels: [], ready })
    const quotas = new Map<string, string>()
    expect(availableReviewer(candidates, builder, quotas).reviewer.name).toBe('codex')
    quotas.set('codex', '2026-12-27T20:00:00Z')
    const next = availableReviewer(candidates, builder, quotas)
    expect(next.reviewer.name).toBe('claude-code')
    expect(next.reason).toContain('codex')
    quotas.set('claude-code', '2026-12-28T20:00:00Z')
    expect(availableReviewer(candidates, builder, quotas).reviewer).toBe(builder)
  })

  it('keeps explicit choices and unavailable credentials out of automatic selection', () => {
    const choice = { builder: 'codex', labels: [], ready }
    expect(automaticReviewers(registry, { ...choice, configured: 'claude-code' })).toEqual([])
    expect(automaticReviewers(registry, { ...choice, labels: ['reviewer:codex'] })).toEqual([])
    expect(automaticReviewers(registry, { ...choice, ready: () => false })).toEqual([])
  })

  it('is codex for work claude-code built, when codex can start', () => {
    expect(reviewerFor(registry, { builder: 'claude-code', labels: [], ready })?.name).toBe('codex')
  })

  it('is claude-code for work codex built', () => {
    expect(reviewerFor(registry, { builder: 'codex', labels: [], ready })?.name).toBe('claude-code')
  })

  it("is nothing when no other agent can start, so the builder's own agent reviews", () => {
    expect(
      reviewerFor(registry, { builder: 'claude-code', labels: [], ready: onlyClaude }),
    ).toBeUndefined()
  })

  it('takes the reviewer the owner configured, even the builder itself', () => {
    expect(
      reviewerFor(registry, {
        configured: 'claude-code',
        builder: 'claude-code',
        labels: [],
        ready,
      })?.name,
    ).toBe('claude-code')
  })

  it('takes the reviewer a reviewer:<name> label asks for', () => {
    expect(
      reviewerFor(registry, { builder: 'codex', labels: ['reviewer:codex'], ready })?.name,
    ).toBe('codex')
  })

  it('refuses an unknown reviewer the owner configured', () => {
    expect(() =>
      reviewerFor(registry, { configured: 'gemini', builder: 'codex', labels: [], ready }),
    ).toThrow(/unknown agent "gemini"/)
  })
})

it('reads replacement credentials only into firewall rules when a harness starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-keys-'))
  const registry = harnessRegistry({
    ...env,
    FACTORY_PROVIDER_KEYS_DIR: dir,
    OPENROUTER_API_KEY: 'original',
  })
  try {
    for (const [provider, harness] of [
      ['openrouter', 'loopcode'],
      ['anthropic', 'claude-code'],
      ['openai', 'codex'],
    ] as const) {
      const key = 'private-' + provider
      expect(JSON.stringify(await registry[harness]().egress())).not.toContain(key)
      saveKey(provider, key, { FACTORY_PROVIDER_KEYS_DIR: dir })
      const agent = registry[harness]()
      expect(JSON.stringify(await agent.egress())).toContain(key)
      expect(
        agent.interactive?.(
          (harness === 'loopcode' ? 'exec-' : '') + '4ebe645d-68eb-4ae0-b666-e6911d9d6700',
        ),
      ).not.toContain(key)
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})
