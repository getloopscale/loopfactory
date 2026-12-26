import { describe, expect, it } from 'vitest'

import { attachesGithubCredential } from './credential-renewal'
import { FakeSandbox } from './fake-sandbox'
import { FORBIDDEN_PATHS, type CodingHarness, type HarnessInput } from './harness'
import { MAX_ITEMS, parsePlan, planPrompt, runPlanner, type PlanDeps } from './plan'
import type { EgressRule } from './sandbox'

const issue = (n: number) => ({ title: `Issue ${n}`, body: `Do ${n}` })
const ending = (plan: object) => `I read the repository.\n\n${JSON.stringify(plan)}`

describe('parsePlan', () => {
  it('excludes a step that declares .github/workflows/ci.yml in its files', () => {
    const step = { title: 'Set up CI', body: 'Run the tests.', files: ['.github/workflows/ci.yml'] }
    const draft = parsePlan(ending({ issues: [issue(1), step, issue(2)] }))!
    expect(draft.items).toEqual([issue(1), issue(2)])
    expect(draft.summary).toContain('Left to a person: Set up CI (a change under .github/)')
  })

  it('keeps a step that declares README.md, without its files', () => {
    const step = { title: 'Document the CLI', body: 'Describe the commands.', files: ['README.md'] }
    expect(parsePlan(ending({ summary: 'One step.', issues: [step] }))).toEqual({
      summary: 'One step.',
      items: [{ title: step.title, body: step.body }],
    })
  })

  it.each([
    ['Set up CI with GitHub Actions', 'Create a GitHub Actions workflow that runs the tests.'],
    ['Publish packages', 'Update GitHub issue #42 when the release is out.'],
    ['Add a CI badge', 'Link to https://github.com/o/app/blob/main/.github/workflows/ci.yml.'],
  ])('keeps a step that only mentions GitHub in its text: %s', (title, body) => {
    const step = { title, body }
    expect(parsePlan(ending({ summary: 'One step.', issues: [step] }))).toEqual({
      summary: 'One step.',
      items: [step],
    })
  })

  it.each([
    ['Add CI', 'Create `.github/workflows/ci.yml` to run tests.'],
    ['Update .github/CODEOWNERS', 'Add a reviewer.'],
    ['Add CI', 'Create [ci.yml](./.github/workflows/ci.yml).'],
  ])('excludes a step that names a path under .github/ in its text: %s', (title, body) => {
    const draft = parsePlan(ending({ issues: [{ title, body }] }))!
    expect(draft.items).toEqual([])
    expect(draft.summary).toContain(`Left to a person: ${title} (a change under .github/)`)
  })

  it('keeps explicit and detected work visible ahead of a long summary', () => {
    const draft = parsePlan(
      ending({
        summary: 'S'.repeat(600),
        leftToPerson: [' Add CI ', 'Add CI', null, ''],
        issues: [issue(1), { title: 'Release', body: 'Edit .github/release.yml' }],
      }),
    )!
    expect(draft.summary).toMatch(
      /^Left to a person: Add CI; Release \(a change under \.github\/\)/,
    )
    expect(draft.summary).toHaveLength(600)
    expect(draft.items).toEqual([issue(1)])
  })

  it('keeps a human-only answer distinct from malformed output and marks truncation', () => {
    const draft = parsePlan(ending({ issues: [], leftToPerson: ['W'.repeat(700)] }))!
    expect(draft.items).toEqual([])
    expect(draft.summary).toHaveLength(600)
    expect(draft.summary.endsWith('…')).toBe(true)
    expect(parsePlan(ending({ issues: [], leftToPerson: [null, ' '] }))).toBeUndefined()
  })

  it('reads the summary and the issues from the object the agent ended with', () => {
    const draft = parsePlan(ending({ summary: 'Two steps.', issues: [issue(1), issue(2)] }))
    expect(draft).toEqual({ summary: 'Two steps.', items: [issue(1), issue(2)] })
  })

  it('takes the last object when the agent wrote others before it', () => {
    const text = `${JSON.stringify({ issues: [issue(9)] })}\nOn second thought:\n${JSON.stringify({ summary: 's', issues: [issue(1)] })}`
    expect(parsePlan(text)?.items).toEqual([issue(1)])
  })

  it('drops an item with no title or no body, and trims what it keeps', () => {
    const draft = parsePlan(
      ending({
        issues: [
          { title: '  Padded  ', body: '  text  ' },
          { title: '', body: 'no title' },
          { title: 'no body', body: '   ' },
          { title: 5, body: 'bad type' },
          'not an object',
          null,
        ],
      }),
    )
    expect(draft?.items).toEqual([{ title: 'Padded', body: 'text' }])
  })

  it('keeps at most ten items, and cuts a title, a body and a summary to size', () => {
    const many = Array.from({ length: 14 }, (_, i) => issue(i))
    expect(parsePlan(ending({ issues: many }))?.items).toHaveLength(MAX_ITEMS)

    const long = parsePlan(
      ending({
        summary: 'S'.repeat(900),
        issues: [{ title: 'T'.repeat(300), body: 'B'.repeat(9_000) }],
      }),
    )!
    expect(long.summary).toHaveLength(600)
    expect(long.items[0].title).toHaveLength(120)
    expect(long.items[0].body).toHaveLength(6_000)
  })

  it('leaves the summary empty when there is none, instead of writing the word undefined', () => {
    expect(parsePlan(ending({ issues: [issue(1)] }))?.summary).toBe('')
  })

  it('is no plan when nothing usable came back', () => {
    expect(parsePlan('I could not decide.')).toBeUndefined()
    expect(parsePlan(ending({ issues: [] }))).toBeUndefined()
    expect(parsePlan(ending({ issues: 'one' }))).toBeUndefined()
    expect(parsePlan(ending({ summary: 'x' }))).toBeUndefined()
    expect(parsePlan('{ broken json')).toBeUndefined()
  })
})

describe('planPrompt', () => {
  it('separates work the builder cannot do into leftToPerson', () => {
    const prompt = planPrompt({ repo: 'o/app', goal: 'Add CI' })
    for (const path of FORBIDDEN_PATHS) expect(prompt).toContain(path)
    expect(prompt).toContain('GitHub Actions workflows')
    expect(prompt).toContain('publish packages')
    expect(prompt).toContain('edit GitHub issues or pull requests')
    expect(prompt).toContain('"leftToPerson"')
    expect(prompt).toContain('"files"')
  })

  it('names the repository and the goal, forbids changes, and asks for independent issues', () => {
    const prompt = planPrompt({ repo: 'o/app', goal: 'Add a CLI' })
    expect(prompt).toContain('o/app')
    expect(prompt).toContain('Add a CLI')
    expect(prompt).toContain('Do not change anything')
    expect(prompt).toContain('must not depend on another issue')
    expect(prompt).toContain(`at most ${MAX_ITEMS} GitHub issues`)
  })
})

describe('runPlanner', () => {
  /** A planner that remembers what it was started with and the firewall in force when it started. */
  function planner(sandbox: FakeSandbox) {
    const started: { input: HarnessInput; egress: EgressRule[] }[] = []
    const harness: CodingHarness = {
      name: 'planner-agent',
      egress: async () => [{ domain: 'api.anthropic.com', headers: { 'x-api-key': 'k' } }],
      run: async (_backend, input) => {
        started.push({ input, egress: sandbox.inForce })
        return { ok: true, summary: 'a plan', costUsd: 0 }
      },
    }
    return { harness, started }
  }

  const deps = (sandbox: FakeSandbox, harness: CodingHarness): PlanDeps => ({
    // No row for the repository: the planner reads it with the defaults.
    db: {
      select: () => ({ from: () => ({ where: async () => [] }) }),
    } as unknown as PlanDeps['db'],
    github: {
      installationToken: async () => ({
        token: 'ghs_plan',
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    },
    api: {
      defaultBranch: async () => 'main',
      branchHead: async () => 'abc123',
      createBranch: async () => {},
    } as unknown as PlanDeps['api'],
    sandbox,
    harness: () => harness,
  })

  const session = {
    repository: 'o/r',
    owner: { owner: 'plan' as const, planId: 1 },
    recipient: { planId: 1 },
    ensureBranches: false,
    prompt: () => 'plan it',
  }

  it('starts the agent read-only, with ask, where the harness starts', async () => {
    const sandbox = new FakeSandbox()
    const { harness, started } = planner(sandbox)
    await runPlanner(deps(sandbox, harness), session as never)
    expect(started).toHaveLength(1)
    expect(started[0]!.input).toMatchObject({ role: 'planner', ask: true })
  })

  it('clones with the GitHub credential and starts the agent with none on the firewall', async () => {
    const sandbox = new FakeSandbox()
    const { harness, started } = planner(sandbox)
    await runPlanner(deps(sandbox, harness), session as never)

    const clone = sandbox.ran.filter(({ command }) => / clone /.test(command))
    expect(clone.length).toBeGreaterThan(0)
    for (const step of clone) expect(attachesGithubCredential(step.egress)).toBe(true)
    expect(attachesGithubCredential(started[0]!.egress)).toBe(false)
    // github.com stays on the allowlist, bare, and the agent's own rule is kept.
    expect(started[0]!.egress).toContainEqual({ domain: 'github.com' })
    expect(started[0]!.egress).toContainEqual({
      domain: 'api.anthropic.com',
      headers: { 'x-api-key': 'k' },
    })
  })

  it('refuses a sandbox that cannot take the credential off, before any agent starts', async () => {
    const sandbox = new FakeSandbox()
    const create = sandbox.create.bind(sandbox)
    sandbox.create = async (spec) => ({ ...(await create(spec)), updateEgress: undefined })
    const { harness, started } = planner(sandbox)
    await expect(runPlanner(deps(sandbox, harness), session as never)).rejects.toThrow(
      /cannot change its firewall/,
    )
    expect(started).toEqual([])
    expect(sandbox.stopped).toBe(1)
  })
})
