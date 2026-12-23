import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { saveCodexLogin } from './codex-auth'
import { lensFor, releaseModeFromEnv, securityFor } from './deps'
import type { HarnessOptions } from './engine-models'
import type { CodingHarness } from './harness'
import { harnessRegistry, type HarnessRegistry } from './harness-registry'

describe('releaseModeFromEnv', () => {
  it('is manual unless told otherwise, so nothing merges by itself', () => {
    expect(releaseModeFromEnv({})).toBe('manual')
    expect(releaseModeFromEnv({ FACTORY_RELEASE_MODE: '' })).toBe('manual')
  })

  it('takes the three modes and refuses any other word', () => {
    for (const mode of ['manual', 'trial', 'auto']) {
      expect(releaseModeFromEnv({ FACTORY_RELEASE_MODE: mode })).toBe(mode)
    }
    expect(() => releaseModeFromEnv({ FACTORY_RELEASE_MODE: 'yolo' })).toThrow(
      /must be manual, trial or auto, got yolo/,
    )
  })
})

describe('lensFor (#701)', () => {
  const built: { name: string; options?: HarnessOptions }[] = []
  const agent =
    (name: string) =>
    (options?: HarnessOptions): CodingHarness => {
      built.push({ name, options })
      return { name } as CodingHarness
    }
  const registry: HarnessRegistry = { 'claude-code': agent('claude-code'), codex: agent('codex') }

  it('is nothing when nothing is chosen for the lens, so the reviewer runs it', () => {
    expect(lensFor(registry, {}, 'codex')).toBeUndefined()
    // A choice for another agent than the reviewer's is not a choice for this one.
    expect(lensFor(registry, { FACTORY_MODEL_LENS: 'claude-code:opus' }, 'codex')).toBeUndefined()
  })

  it('is the agent FACTORY_LENS names, with the lens model and effort', () => {
    built.length = 0
    const env = { FACTORY_LENS: 'codex', FACTORY_MODEL_LENS: 'codex:gpt-6.1-terra' }
    expect(lensFor(registry, env, 'claude-code')?.name).toBe('codex')
    expect(built).toEqual([{ name: 'codex', options: { model: 'gpt-6.1-terra' } }])
  })

  it("is the reviewer's agent built again when only a model or an effort is chosen for the lens on it", () => {
    built.length = 0
    expect(lensFor(registry, { FACTORY_EFFORT_LENS: 'codex:low' }, 'codex')?.name).toBe('codex')
    expect(built).toEqual([{ name: 'codex', options: { effort: 'low' } }])
  })

  it('refuses an agent the factory does not know', () => {
    expect(() => lensFor(registry, { FACTORY_LENS: 'nobody' }, 'codex')).toThrow(/unknown agent/)
  })
})

describe('Codex security on a host without a CLI cache', () => {
  it.each([
    { model: undefined, status: 200, expected: { model: 'gpt-6.1-terra', effort: 'high' } },
    {
      model: 'codex:other',
      status: 200,
      expected: { model: 'other', effort: 'medium' },
    },
    {
      model: 'claude-code:sonnet',
      status: 200,
      expected: { model: 'gpt-6.1-terra', effort: 'high' },
    },
    { model: 'codex:unknown', status: 200, expected: undefined },
    { model: undefined, status: 503, expected: undefined },
  ])('selects $model with discovery status $status', async ({ model, status, expected }) => {
    const home = mkdtempSync(join(tmpdir(), 'security-models-'))
    const env = {
      FACTORY_CODEX_HOME: home,
      FACTORY_CODEX_AUTH: 'subscription',
      FACTORY_SECURITY: 'codex',
      FACTORY_MODEL_SECURITY: model,
    }
    try {
      vi.stubEnv('HOME', home)
      await saveCodexLogin(
        { access: 'test', refresh: 'test', idToken: 'test', expires: Date.now() + 9 * 86_400_000 },
        env,
      )
      vi.stubGlobal('fetch', async () =>
        Response.json(
          {
            models: [
              {
                slug: 'gpt-6.1-terra',
                visibility: 'list',
                supported_reasoning_levels: [
                  { effort: 'medium' },
                  { effort: 'high' },
                  { effort: 'xhigh' },
                ],
              },
              {
                slug: 'other',
                visibility: 'list',
                supported_reasoning_levels: [{ effort: 'medium' }],
              },
            ],
          },
          { status },
        ),
      )
      const agent = await securityFor(harnessRegistry(env), env)
      if (expected) {
        expect(agent?.name).toBe('codex')
        expect(agent?.effort).toBe(expected.effort)
        expect(agent?.model).toBe(expected.model)
        const switched = { ...env, FACTORY_CODEX_AUTH: 'api-key', OPENAI_API_KEY: 'test' }
        expect(await securityFor(harnessRegistry(switched), switched)).toBeUndefined()
      } else {
        expect(agent).toBeUndefined()
      }
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
