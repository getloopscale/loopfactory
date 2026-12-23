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
