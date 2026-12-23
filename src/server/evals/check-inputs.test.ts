import { it, expect, vi } from 'vitest'
import { answersBlocked, blockedIssues, publicSettings, resolveAgents } from './check-inputs'
vi.mock('../scheduler/judge', () => ({
  modelReadinessJudge: () => async () => ({
    response: JSON.stringify({
      verdict: 'blocked',
      missing: 'workflow',
      question: '',
      reason: 'workflow',
    }),
  }),
}))
it('returns the actual readiness verdict and missing prerequisite to the live assertions', async () => {
  expect(await answersBlocked(blockedIssues[0])).toMatchObject({
    verdict: 'blocked',
    missing: 'workflow',
  })
})
it('resolves role overrides and tagged models from public settings in the checkout', () => {
  const settings = publicSettings({
    FACTORY_HARNESS: 'claude-code',
    FACTORY_SECURITY: 'codex',
    FACTORY_MODEL_BUILDER: 'codex:custom',
    EVALUATION_OPENAI_API_KEY: 'secret',
    DATABASE_URL: 'db',
    FACTORY_CODEX_HOME: 'private',
  })
  expect(settings).toEqual({
    FACTORY_HARNESS: 'claude-code',
    FACTORY_SECURITY: 'codex',
    FACTORY_MODEL_BUILDER: 'codex:custom',
    OPENAI_API_KEY: 'placeholder',
  })
  expect(resolveAgents(settings, ['harness:codex']).builder).toMatchObject({
    name: 'codex',
    model: 'custom',
  })
})

it('refuses a fallback reviewer or planner when evaluation credentials differ', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const prod = {
    FACTORY_HARNESS: 'claude-code',
    ANTHROPIC_API_KEY: 'prod',
    OPENAI_API_KEY: 'prod-codex',
    EVALUATION_ANTHROPIC_API_KEY: 'eval',
  }
  expect(() => matchedSettings(prod, [])).toThrow(/setup/)
  expect(
    matchedSettings({ ...prod, EVALUATION_OPENAI_API_KEY: 'eval-codex' }, []).setup,
  ).toMatchObject({ builder: 'claude-code', reviewer: 'codex', planner: 'codex' })
})

it('binds the security effort actually exercised to the receipt', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const { selected, setup } = matchedSettings(
    { ANTHROPIC_API_KEY: 'prod', EVALUATION_ANTHROPIC_API_KEY: 'eval' },
    [],
  )
  expect(selected.security?.effort).toBeTruthy()
  expect(setup.securityEffort).toEqual(selected.security?.effort)
})

it('pins evaluation authentication even on a host with a subscription login', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const plan = matchedSettings(
    {
      OPENAI_API_KEY: 'production',
      EVALUATION_OPENAI_API_KEY: 'evaluation',
      FACTORY_HARNESS: 'codex',
    },
    [],
  )
  expect(plan.settings.FACTORY_CODEX_AUTH).toBe('api-key')
})

it.each([false, true])(
  'fingerprints the selected reviewer options with explicit reviewer %s',
  async (explicit) => {
    const { matchedSettings } = await import('./check-inputs')
    const { selected, setup } = matchedSettings(
      {
        FACTORY_HARNESS: 'claude-code',
        FACTORY_CODEX_AUTH: 'api-key',
        ANTHROPIC_API_KEY: 'prod',
        EVALUATION_ANTHROPIC_API_KEY: 'eval',
        FACTORY_MODEL_BUILDER: 'claude-code:opus',
        FACTORY_MODEL_REVIEWER: 'claude-code:sonnet',
        FACTORY_EFFORT_BUILDER: 'claude-code:high',
        FACTORY_EFFORT_REVIEWER: 'claude-code:low',
        ...(explicit ? { FACTORY_REVIEWER: 'claude-code' } : {}),
      },
      [],
    )
    expect(selected.reviewer.model).toBe(explicit ? 'sonnet' : 'opus')
    expect(setup.reviewerModel).toBe(selected.reviewer.model)
    expect(setup.reviewerEffort).toBe(selected.reviewer.effort)
  },
)
it('records that the builder plans even without a separate planner', async () => {
  const { matchedSettings } = await import('./check-inputs')
  const { selected } = matchedSettings(
    { FACTORY_HARNESS: 'codex', OPENAI_API_KEY: 'prod', EVALUATION_OPENAI_API_KEY: 'eval' },
    [],
  )
  expect(selected.planner).toBeUndefined()
  expect(selected.builder).toMatchObject({ resumable: true })
})
