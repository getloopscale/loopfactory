import { describe, expect, it } from 'vitest'

import { attachesGithubCredential } from './credential-renewal'
import { FakeSandbox } from './fake-sandbox'
import { FORBIDDEN_PATHS, type CodingHarness, type HarnessInput } from './harness'
import { MAX_ITEMS, parsePlan, planPrompt, runPlanner, type PlanDeps } from './plan'
import type { EgressRule } from './sandbox'

const issue = (n: number) => ({ title: `Issue ${n}`, body: `Do ${n}` })
const ending = (plan: object) => `I read the repository.\n\n${JSON.stringify(plan)}`

describe('parsePlan', () => {
  it.each([
    'Update the existing GitHub Actions workflow file',
    'Add a GitHub Actions test workflow',
    'Create a test .github/workflows/ci.yml',
    'Modify [.github/workflows/ci.yml](https://example.com/ci)',
    'Remove [GitHub Actions workflow](https://example.com/ci)',
    'Create a GitHub Actions workflow file',
    'Add a CI workflow (GitHub Actions)',
    'Use .github/workflows/ci.yml to define a new test workflow',
    'Remove [ci.yml](.github/workflows/ci.yml)',
    'Modify the GitHub Actions workflow YAML file',
    'Delete [the workflow](./.github/workflows/ci.yml)',
    'Use .github/CODEOWNERS to add a new reviewer',
    'Run npm publish --dry-run=false',
    'Run npm publish --dry-run and npm publish',
    'Run npm publish --dry-run --no-dry-run',
    'Use .github/workflows/ci.yml as a template and edit .github/CODEOWNERS',
    'Remove the GitHub Actions workflow file (ci.yml)',
    'Run npm publish --dry-run && npm publish',
    'Run npm publish --dry-run and publish the package',
    'Add a GitHub Actions CI workflow to run tests',
    'Create a workflow to build and test on GitHub Actions',
    'Update GitHub issue #42 directly',
    '- npm publish',
    'Create [ci.yml](.github/workflows/ci.yml)',
    'Test automation: create .github/workflows/ci.yml',
    'Test suite must run via a new .github/workflows/ci.yml',
    'Add a workflow to run tests on GitHub Actions',
    'Create a workflow running tests on GitHub Actions',
    'Add a CI workflow triggered by pull requests',
    'Create a workflow that builds the app using GitHub Actions',
    'Test setup requires adding .github/workflows/test.yml',
    'Documentation: update GitHub issue #42',
    'Test automation: publish packages',
    'Add a badge to .github/README.md',
    'Set up CI with GitHub Actions',
    'Configure GitHub Actions to run tests',
    'Update GitHub issue #42',
    'Change the title of the pull request',
    'Publish packages',
    'Publish the CLI to npm',
    'Publish packages without a dry run',
    'Create a test workflow at .github/workflows/test.yml',
    'Document the CLI and update GitHub issue #42',
    'Read the configuration, then edit .github/CODEOWNERS',
    'Add a workflow for GitHub Actions',
    'Document the CLI, create .github/workflows/ci.yml, and publish packages',
    'Read the README, update GitHub issue #42',
    'Add tests and a CI workflow',
    'Create a new GitHub Actions workflow',
  ])('excludes "%s" in either field even as the only step', (request) => {
    for (const step of [
      { title: request, body: 'Required.' },
      { title: 'Delivery', body: request },
    ]) {
      const draft = parsePlan(ending({ issues: [step] }))!
      expect(draft.items).toEqual([])
      expect(draft.summary).toContain('Left to a person')
    }
  })

  it.each([
    ['Add [CI](.github/workflows/ci.yml) to README.md', 'Verify the result.'],
    ['Update README.md to describe .github/workflows/ci.yml', 'Verify the result.'],
    [
      'Add a link to https://github.com/org/repo/blob/main/.github/workflows/ci.yml in README.md',
      'Verify the result.',
    ],
    ['Update the issue title in the sidebar', 'Verify the result.'],
    [
      'Add [CI](https://github.com/org/repo/blob/main/.github/workflows/ci.yml) to README.md',
      'Verify the destination.',
    ],
    ['Document the release command', 'Run npm publish --dry-run to verify package contents.'],
    ['Use .github/workflows/ci.yml as a fixture', 'Check the parser.'],
    ['Add a GitHub Actions workflow file example to README.md', 'Only change the docs.'],
    ['Run npm publish --dry-run', 'Verify the result.'],
    ['Remove [CI](.github/workflows/ci.yml) from docs/setup.md', 'Verify the result.'],
    ['Update the pull request body in the preview panel', 'Verify the result.'],
    ['Run pnpm publish --access public --dry-run', 'Verify the result.'],
    ['Run yarn publish --dry-run=true', 'Verify the result.'],
    ['Read .github/workflows/ci.yml to document the build', 'Verify the result.'],
    ['Add a link to [CI](.github/workflows/ci.yml)', 'Verify the result.'],
    ['Add a status badge for .github/workflows/ci.yml to README.md', 'Show the build result.'],
    ['Add a README link pointing to .github/workflows/ci.yml', 'Use relative paths.'],
    ['Add a link to ./.github/workflows/ci.yml', 'Use the README.'],
    ['Document the pipeline', 'Add a [workflow link](.github/workflows/ci.yml).'],
    ['Update the issue details page', 'Render the issue title.'],
    ['Add a link to .github/workflows/ci.yml in README.md', 'Keep the link relative.'],
    ['Add a CI workflow badge to README.md', 'Show its status.'],
    ['Update the pull request review panel', 'Show a list of reviews.'],
    ['Add a GitHub Actions workflow status widget', 'Display the latest result.'],
    ['Update README.md', 'Link to the existing .github/workflows/ci.yml.'],
    ['Display the issue title', 'Add tests.'],
    ['Show the pull request body', 'Link to the source on GitHub.'],
    ['Document the CI workflow', 'Explain how to set up CI with GitHub Actions.'],
    ['Test the workflow parser', 'Use .github/workflows/ci.yml as a fixture.'],
    ['Document npm publish', 'Add tests for the npm publish command.'],
    ['Update issue title rendering', 'Show the issue title on GitHub.'],
    ['Add GitHub Actions documentation', 'Describe the CI workflow.'],
    ['Update GitHub Actions workflow documentation', 'Describe the existing setup.'],
    ['Update the issue list', 'Display the title on GitHub.'],
    ['Document releases', 'Explain how to publish packages with npm publish.'],
    ['Add tests for issue titles', 'Do not update GitHub issue #42.'],
    ['Display release status', 'Check whether the CI workflow passed.'],
  ])('keeps descriptive references in "%s" without changing the summary', (title, body) => {
    const step = { title, body }
    expect(parsePlan(ending({ summary: 'One step.', issues: [step] }))).toEqual({
      summary: 'One step.',
      items: [step],
    })
  })

  it.each([
    ['Add CI', 'Create `.github/workflows/ci.yml` to run tests.', '.github/'],
    ['Update .github/CODEOWNERS', 'Add a reviewer.', '.github/'],
    ['Add a CI workflow', 'Run the tests.', 'GitHub Actions workflow'],
    ['Release', 'Run pnpm publish.', 'publishing a package'],
    ['Update the issue body', 'Describe the fix.', 'editing an issue'],
    ['Edit GitHub issue #42', 'Describe the fix.', 'editing an issue'],
    ['Edit the pull request title', 'Mention the change.', 'editing an issue'],
  ])('leaves %s to a person even when proposed as an issue', (title, body, reason) => {
    const draft = parsePlan(ending({ issues: [issue(1), { title, body }, issue(2)] }))!
    expect(draft.items).toEqual([issue(1), issue(2)])
    expect(draft.summary).toContain(`Left to a person: ${title}`)
    expect(draft.summary).toContain(reason)
  })

  it('keeps explicit and detected work visible ahead of a long summary', () => {
    const draft = parsePlan(
      ending({
        summary: 'S'.repeat(600),
        leftToPerson: [' Add CI ', 'Add CI', null, ''],
        issues: [issue(1), { title: 'Release', body: 'Publish the package' }],
      }),
    )!
    expect(draft.summary).toMatch(/^Left to a person: Add CI; Release \(publishing a package\)/)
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
