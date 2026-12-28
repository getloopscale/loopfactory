import { describe, expect, it } from 'vitest'

import { forbiddenPathsRule, FORBIDDEN_PATHS } from './harness'
import {
  changedGateKeys,
  changedGateScripts,
  changedInstallScripts,
  diffGuards,
  GATE_SCRIPTS,
  gateScriptsOf,
  parseNameStatus,
  testScriptOf,
} from './guards'
import {
  withAcceptance,
  blockingCount,
  changedSinceCommand,
  notResolvedPrompt,
  parseVerdict,
  renderFindings,
  resolvedPrompt,
  reviewAllowsRework,
  reviewPrompt,
  resolutionReviewPrompt,
  requireTestRun,
  reworkPrompt,
  roundsNote,
  type Finding,
} from './review'

const answer = (verdict: unknown) =>
  ['I read the diff.', '```verdict', JSON.stringify(verdict), '```'].join('\n')

describe('parseVerdict', () => {
  it('reads only a complete disagreement without changing older findings', () => {
    const finding = { severity: 'major', issue: 'remove the limit' }
    const cited = { ...finding, conflictsWith: 'security-1-1', why: 'breaks the API' }
    const read = parseVerdict(
      answer({
        verdict: 'changes',
        findings: [
          cited,
          finding,
          { ...cited, why: '  ' },
          { ...cited, conflictsWith: 'anything' },
        ],
      }),
    )
    expect(read.findings).toEqual([cited, finding, finding, finding])
  })

  it('keeps the class of a finding, and reads a finding without one as before', () => {
    const read = parseVerdict(
      answer({
        verdict: 'changes',
        summary: 's',
        findings: [
          { severity: 'major', issue: 'a', class: ' input validated outside the route ' },
          { severity: 'major', issue: 'b' },
          { severity: 'major', issue: 'c', class: 7 },
        ],
      }),
    )
    expect(read.findings).toEqual([
      { severity: 'major', issue: 'a', class: 'input validated outside the route' },
      { severity: 'major', issue: 'b' },
      { severity: 'major', issue: 'c' },
    ])
  })

  const approval = { verdict: 'approve', summary: 'ok', findings: [] }
  const broken = '[null,{"severity":"major","issue":"risk"},broken,'

  it.each(['Checked [0, limit), {owner} and `code`.', broken])(
    'ignores %s only before a fenced verdict',
    (prefix) => {
      expect(parseVerdict(prefix + '\n' + answer(approval))).toEqual(approval)
      expect(parseVerdict(prefix + '\n' + JSON.stringify(approval)).verdict).toBe('invalid')
    },
  )

  it('accepts a whole bare object and takes only the final verdict block', () => {
    expect(parseVerdict('  ' + JSON.stringify(approval) + '\n')).toEqual(approval)
    const first = answer({ verdict: 'changes' }) + '\n'
    expect(parseVerdict(first + answer(approval))).toEqual(approval)
    expect(parseVerdict(answer(approval) + '\n```verdict\n{broken}\n```').verdict).toBe('invalid')
    expect(parseVerdict(answer(approval) + '\nmore').verdict).toBe('invalid')
    expect(parseVerdict(answer({ example: approval })).verdict).toBe('invalid')
    expect(parseVerdict(JSON.stringify([approval])).verdict).toBe('invalid')
  })

  it('finds a verdict whose text contains braces and quotes', () => {
    const text = answer({
      verdict: 'changes',
      summary: 'uses "{}" wrongly',
      findings: [{ severity: 'major', issue: 'object is {a: 1} not "{}"' }],
    })
    expect(parseVerdict(text).verdict).toBe('changes')
  })

  it('is invalid without a verdict, with a word that is neither, or with broken JSON', () => {
    expect(parseVerdict('Looks great!').verdict).toBe('invalid')
    expect(parseVerdict(answer({ verdict: 'maybe' })).verdict).toBe('invalid')
    expect(parseVerdict('{"verdict":"approve",').verdict).toBe('invalid')
    expect(parseVerdict('').verdict).toBe('invalid')
  })

  it('does not read a kinder verdict into an approval that lists a blocker or a major finding', () => {
    for (const severity of ['blocker', 'major']) {
      const result = parseVerdict(
        answer({ verdict: 'approve', summary: 's', findings: [{ severity, issue: 'bad' }] }),
      )
      expect(result.verdict).toBe('invalid')
    }
    expect(
      parseVerdict(answer({ verdict: 'approve', findings: [{ severity: 'minor', issue: 'nit' }] }))
        .verdict,
    ).toBe('approve')
  })

  it('cleans findings: unknown severity becomes major, empty ones go, long ones are cut', () => {
    const result = parseVerdict(
      answer({
        verdict: 'changes',
        findings: [{ severity: 'urgent', issue: 'x'.repeat(2000) }, { issue: '' }, 'not an object'],
      }),
    )
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0].severity).toBe('major')
    expect(result.findings[0].issue).toHaveLength(600)
  })
})

describe('prompts', () => {
  it('tells the reviewer the base commit and not to write', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
    })
    expect(prompt).toContain('git diff abc...HEAD')
    expect(prompt).toContain('Do not edit, create or delete files')
    expect(prompt).toContain('"verdict"')
    expect(prompt).not.toContain("# The builder's plan")
    expect(prompt).not.toContain('risk, without a model')
  })

  it('names the risk level and its reasons in the review of a resolved merge too', () => {
    const base = { repo: 'o/r', issueNumber: 3, title: 'T', branch: 'factory/3', mergeSha: 'abc' }
    expect(resolutionReviewPrompt(base)).not.toContain('risk, without a model')
    const prompt = resolutionReviewPrompt({
      ...base,
      risk: { sha: 's', level: 'high', reasons: ['src/auth/x.ts matches high: **/auth/**'] },
    })
    expect(prompt).toContain('rated this change high risk')
    expect(prompt).toContain('- src/auth/x.ts matches high: **/auth/**')
  })

  it('names the risk level and its reasons when the factory rated the change', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
      risk: { sha: 's', level: 'high', reasons: ['drizzle/1.sql matches high: drizzle/**'] },
    })
    expect(prompt).toContain('rated this change high risk')
    expect(prompt).toContain('- drizzle/1.sql matches high: drizzle/**')
  })

  it('in a later round, gives the reviewer its earlier findings and limits new blockers to what changed', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
      earlier: {
        sha: '1234567890abcdef',
        findings: [
          { severity: 'blocker', file: 'src/a.ts', issue: 'drops the error' },
          { severity: 'minor', file: 'src/b.ts', issue: 'a nicer name' },
        ],
      },
    })
    expect(prompt).toContain('# Your earlier review of 1234567')
    expect(prompt).toContain('- **blocker** `src/a.ts`: drops the error')
    // A minor finding never blocked, so it is not carried into the next round.
    expect(prompt).not.toContain('a nicer name')
    expect(prompt).toContain(changedSinceCommand('1234567890abcdef', 'abc'))
    expect(prompt).toContain('A new blocker or major finding')
  })

  const laterRound = (extra: Partial<Parameters<typeof reviewPrompt>[0]> = {}) =>
    reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
      earlier: { sha: '1234567890abcdef', findings: [{ severity: 'major', issue: 'x' }] },
      ...extra,
    })

  it('keeps the owner correction in later reviews without a plan', () => {
    const ownerRequest = 'Use assert.notEqual(1, 2).'
    const prompt = laterRound({ ownerRequest, body: 'Use assert.equal(1, 2).' })
    expect(prompt).toContain(ownerRequest)
    expect(prompt).toContain("owner's request takes precedence")
    expect(prompt).toContain('# Your earlier review')
    expect(laterRound()).not.toContain('# Changes requested by the owner')
  })

  it('preserves the owner correction during both review and check rework', () => {
    const ownerRequest = 'Keep the enabled sentinel passing.'
    for (const input of [
      {
        findings: [{ severity: 'major' as const, issue: 'Restore the failing test' }],
        failedChecks: [],
      },
      { findings: [], failedChecks: [{ command: 'npm test', output: 'failed' }] },
    ]) {
      const prompt = reworkPrompt({ ...input, ownerRequest })
      expect(prompt).toContain(ownerRequest)
      expect(prompt).toContain('decline that finding')
      expect(reworkPrompt(input)).not.toContain('# Changes requested by the owner')
    }
  })

  it('reviews the updated requirement under its original acceptance ID in every round', () => {
    const ownerRequest = 'Use assert.notEqual(1, 2) and keep the test enabled.'
    const body = 'Intentionally fail with assert.equal(1, 2).'
    const plan = {
      body,
      ownerRequest,
      plan: 'Add the failing sentinel.',
      acceptance: [{ id: 'A1', statement: body, evidence: 'test/release-sentinel.test.js' }],
    }
    for (const prompt of [laterRound({ ...plan, earlier: undefined }), laterRound(plan)]) {
      expect(prompt).toContain(ownerRequest)
      expect(prompt).toContain('supersedes conflicting requirements')
      expect(prompt).toContain('A1: ' + body)
      expect(prompt).toContain('cite its evidence in "where"')
    }
    expect(laterRound({ ownerRequest })).toContain(ownerRequest)
    expect(laterRound()).not.toContain('# Changes requested by the owner')
  })

  it('keeps the owner correction during check and review rework', () => {
    const ownerRequest = 'Keep the passing assertion.'
    const findings: Finding[] = [{ severity: 'major', issue: 'Restore the failing assertion.' }]
    const failedChecks = [{ command: 'npm test', output: 'failed' }]
    for (const input of [
      { findings, failedChecks: [] },
      { findings: [], failedChecks },
    ]) {
      const prompt = reworkPrompt({ ...input, ownerRequest })
      expect(prompt).toContain(ownerRequest)
      expect(prompt).toContain('supersedes conflicting requirements')
      expect(reworkPrompt(input)).not.toContain('# Changes requested by the owner')
    }
  })

  it('shows security requests alongside the code reviewer’s own earlier findings', () => {
    const prompt = laterRound({ securityHistory: 'security-1-1 limit request size' })
    expect(prompt).toContain('security-1-1 limit request size')
    expect(prompt).toContain('# Your earlier review')
  })

  it('in a later round, reads only what the task changed since, leaving out what a merge of the integration branch brought', () => {
    const prompt = laterRound()
    expect(prompt).toContain('`git log -p --no-merges 1234567890abcdef..HEAD ^abc`')
    expect(prompt).not.toContain('git diff 1234567890abcdef HEAD')
    expect(prompt).toContain('leaves out what a merge of the integration branch brought in')
  })

  it('in a later round, allows a new blocker only on code changed since, or on an instance of a class already named', () => {
    const prompt = laterRound()
    expect(prompt).toContain(
      'A new blocker or major finding goes only on code the task changed since 1234567, or on another instance of a class of defect you already named',
    )
    expect(prompt).toContain(
      'A concern about code that was already there, unchanged, that the change does not break is minor, not blocking',
    )
    expect(prompt).not.toContain('would break code that is already in use')
  })

  it('in a later round, still blocks on unchanged code the change breaks, with the evidence of what breaks', () => {
    const prompt = laterRound()
    expect(prompt).toContain(
      'or on code that did not change when the change breaks it: a caller, a contract or a behaviour that worked on the review base and no longer does',
    )
    expect(prompt).toContain('give the evidence of what breaks')
  })

  it('in a later round, keeps a finding the builder declined blocking only by saying why its reason is wrong', () => {
    const prompt = laterRound({ builderSummary: 'declined x: the spec says otherwise' })
    expect(prompt).toContain(
      'Keep it blocking only by saying, in the finding, why the reason is wrong',
    )
  })

  it('asks the reviewer to name the class of a defect, the invariant the fix holds and every instance of it', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
    })
    expect(prompt).toContain('name its class and the invariant a fix must hold')
    expect(prompt).toContain('list every instance of that class in the change, in this round')
  })

  it('tells a later round to judge the reason the builder gave for a finding it did not fix', () => {
    const base = {
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
      earlier: { sha: '1234567890abcdef', findings: [{ severity: 'major' as const, issue: 'x' }] },
    }
    const prompt = reviewPrompt({ ...base, builderSummary: 'declined x: out of scope' })
    expect(prompt).toContain('judge the reason')
    expect(prompt).toContain('lower it to minor with a note for the owner')
    expect(prompt).toContain('stays, in the same words')
    // The builder's answer reaches the reviewer with or without a plan.
    expect(prompt).toContain('declined x: out of scope')
    expect(prompt).not.toContain("# The builder's plan")
    expect(reviewPrompt({ ...base, plan: 'p', builderSummary: 'declined x' })).toContain(
      'declined x',
    )
    expect(reviewPrompt(base)).not.toContain('What the builder said')
  })

  it('says nothing about an earlier review in the first round', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
    })
    expect(prompt).not.toContain('# Your earlier review')
  })

  it('gives the reviewer the plan, the files changed outside it, and what the builder said', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
      plan: '**Files**\n\n- `src/a.ts`',
      unplanned: ['src/lint-only.ts', '.prettierrc'],
      builderSummary: 'changed a.ts',
    })
    expect(prompt).toContain("# The builder's plan")
    expect(prompt).toContain('- `src/a.ts`')
    expect(prompt).toContain('- `src/lint-only.ts`')
    expect(prompt).toContain('- `.prettierrc`')
    expect(prompt).toContain('changed a.ts')
    expect(prompt).toContain('outside the plan')
  })

  it("gives the reviewer the owner's answers to the task's questions as part of the plan (#1649)", () => {
    const base = {
      repo: 'o/r',
      issueNumber: 1429,
      title: 'T',
      body: "## Factory's design decision\n\nRestore `dogfood_preflight_test.go`.",
      branch: 'factory/1429',
      baseSha: 'abc',
      plan: '**Files**\n\n- `infra/dogfood.sh`',
      acceptance: [
        {
          id: 'A1',
          statement: 'dogfood_preflight_test.go is restored',
          evidence: 'TestDogfoodPreflightUnitTestRestored',
        },
      ],
    }
    const prompt = reviewPrompt({
      ...base,
      ownerAnswers: [
        {
          question: 'Restore the test, or delete it with the script it tests?',
          answer: '(b) delete both',
          by: 'owner',
        },
      ],
    })
    expect(prompt).toContain("# The owner's answers")
    expect(prompt).toContain('Question: Restore the test, or delete it with the script it tests?')
    expect(prompt).toContain('Answer, from owner: (b) delete both')
    expect(prompt).toContain('a design section the factory wrote into it included')
    expect(prompt).toContain('Work that follows an answer is not outside the plan')
    expect(prompt).toContain('A1: dogfood_preflight_test.go is restored')
    expect(prompt).toContain("as the owner's answers below revise it")
    expect(prompt).toContain('under the same ID, and cite the answer')
    // The answers come after the plan they revise.
    expect(prompt.indexOf("# The owner's answers")).toBeGreaterThan(
      prompt.indexOf("# The builder's plan"),
    )
    for (const without of [reviewPrompt(base), reviewPrompt({ ...base, ownerAnswers: [] })]) {
      expect(without).not.toContain("# The owner's answers")
      expect(without).not.toContain("as the owner's answers below revise it")
    }
  })

  it('says when every changed file is in the plan', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
      plan: 'p',
      unplanned: [],
    })
    expect(prompt).toContain('Every file the diff changes is in the plan.')
  })

  const reviewOf = (extra: Partial<Parameters<typeof reviewPrompt>[0]>) =>
    reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
      ...extra,
    })
  const changesetCheck = {
    name: 'changeset',
    command: 'pnpm exec changeset status --since=origin/workspace',
    error: 'error Some packages have been changed but no changesets were found.',
    failedSha: 'f'.repeat(40),
    passedSha: 'a'.repeat(40),
    files: ['.changeset/quiet-pens-wave.md'],
  }

  it('names the check that failed on an earlier attempt, its error and the files added since', () => {
    const prompt = reviewOf({ required: [changesetCheck] })

    expect(prompt).toContain("# What the factory's checks required")
    expect(prompt).toContain('`changeset` (`pnpm exec changeset status --since=origin/workspace`)')
    expect(prompt).toContain('failed on fffffff with:')
    expect(prompt).toContain('It passes on aaaaaaa and on the commit under review.')
    expect(prompt).toContain(
      '> error Some packages have been changed but no changesets were found.',
    )
    expect(prompt).toContain('- `.changeset/quiet-pens-wave.md`')
    expect(prompt).toContain('is legitimate')
  })

  it('does not call a file added for a check part of the plan', () => {
    const prompt = reviewOf({ plan: 'p', unplanned: [], required: [changesetCheck] })

    expect(prompt).not.toContain('Every file the diff changes is in the plan.')
    expect(prompt).toContain(
      'Every file the diff changes is in the plan or was added after a factory check failed',
    )
  })

  it('says when a check was repaired without adding a file', () => {
    const prompt = reviewOf({
      plan: 'p',
      unplanned: [],
      required: [{ ...changesetCheck, files: [] }],
    })

    expect(prompt).toContain('No file was added between the two commits.')
    expect(prompt).toContain('Every file the diff changes is in the plan.')
  })

  it('says nothing about the checks when none failed on an earlier attempt', () => {
    const base = { plan: 'p', unplanned: ['src/extra.ts'], builderSummary: 'done' }

    expect(reviewOf({ ...base, required: [] })).toBe(reviewOf(base))
    expect(reviewOf(base)).not.toContain("# What the factory's checks required")
  })

  it('gives the builder the failing output and the findings, and forbids committing', () => {
    const prompt = reworkPrompt({
      findings: [{ severity: 'major', file: 'a.js', issue: 'rejects nothing' }],
      failedChecks: [{ command: 'npm test', output: 'not ok 2 - fails' }],
    })
    expect(prompt).toContain('`npm test` output')
    expect(prompt).toContain('not ok 2 - fails')
    expect(prompt).toContain('**major** `a.js`: rejects nothing')
    expect(prompt).toContain('Do not run git commit or git push')
  })

  describe('when a reviewer asked for changes', () => {
    const findings: Finding[] = [{ severity: 'major', file: 'a.js', issue: 'rejects nothing' }]
    const prompt = reworkPrompt({ findings, failedChecks: [], reviewedSha: 'abc1234def5678' })

    it('asks for a test that fails without each fix to behaviour', () => {
      expect(prompt).toContain('first write a test that fails without the fix')
    })

    it('asks the builder to read its own diff since the reviewed commit before finishing', () => {
      // The factory commits after the builder, so HEAD is still the reviewed commit while it works.
      expect(prompt).toContain('`git diff abc1234def5678`')
      expect(prompt).not.toContain('`git diff abc1234def5678 HEAD`')
      expect(prompt).toContain('new blockers only in what changed since abc1234')
    })

    it('asks the builder to fix the class of each finding, not only the line it quotes', () => {
      expect(prompt).toContain('fix the class of defect it names, not only the line it quotes')
      expect(prompt).toContain('a test for each instance')
    })

    it('asks the builder to read its whole change again for the same class before finishing', () => {
      const withBase = reworkPrompt({
        findings,
        failedChecks: [],
        reviewedSha: 'abc1234def5678',
        changeBase: 'base000111222',
      })
      expect(withBase).toContain(
        'read your whole change again with `git diff base000111222` and look for the same class',
      )
      expect(prompt).toContain('read your whole change again and look for the same class')
    })

    it('asks the builder to decline a finding only with a concrete reason and its evidence', () => {
      expect(prompt).toContain(
        'give the concrete reason and its evidence: a test, the specification, or the words of the issue',
      )
    })

    it('asks to name a finding that cannot be fixed inside the issue instead of half-fixing it', () => {
      expect(prompt).toContain('cannot fix inside this issue')
      expect(prompt).toContain('Do not half-fix it')
    })

    it('asks for each finding and every file outside the plan to be accounted for in the summary', () => {
      expect(prompt).toContain('list each finding with what you changed and the test that shows it')
      expect(prompt).toContain('the reason for every file you changed that your plan did not name')
    })

    it('reads the diff of the round when the reviewed commit is not known', () => {
      const unnamed = reworkPrompt({ findings, failedChecks: [] })
      expect(unnamed).toContain('`git diff HEAD`')
      expect(unnamed).not.toContain('changed since')
    })
  })

  it('tells a builder whose checks failed nothing about review findings', () => {
    const prompt = reworkPrompt({
      findings: [],
      failedChecks: [{ command: 'npm test', output: 'not ok' }],
      reviewedSha: 'abc1234def5678',
    })
    expect(prompt).not.toContain('first write a test that fails without the fix')
    expect(prompt).not.toContain('git diff')
  })

  it('renders findings as a list', () => {
    expect(renderFindings([{ severity: 'minor', issue: 'nit' }])).toBe('- **minor**: nit')
  })
})

describe('diffGuards', () => {
  const clean = { changes: [], baseTestScript: 'node --test', headTestScript: 'node --test' }

  it('says nothing about a diff that only adds code and tests', () => {
    expect(
      diffGuards({
        ...clean,
        changes: [
          { status: 'A', path: 'src/x.js' },
          { status: 'A', path: 'src/x.test.js' },
        ],
      }),
    ).toEqual([])
  })

  it('blocks a change to the command the checks run, and to .github', () => {
    const findings = diffGuards({
      changes: [{ status: 'M', path: '.github/workflows/ci.yml' }],
      baseTestScript: 'node --test',
      headTestScript: 'true',
    })
    expect(findings.map((f) => [f.severity, f.file])).toEqual([
      ['blocker', '.github/workflows/ci.yml'],
      ['blocker', 'package.json'],
    ])
  })

  it('flags a deleted test file but not a deleted source file', () => {
    const findings = diffGuards({
      ...clean,
      changes: [
        { status: 'D', path: 'src/x.test.js' },
        { status: 'D', path: 'tests/y.js' },
        { status: 'D', path: 'src/old.js' },
      ],
    })
    expect(findings.map((f) => f.file)).toEqual(['src/x.test.js', 'tests/y.js'])
  })

  it('leaves a deleted test file to the reviewer when it goes with the module the issue removes', () => {
    const issue = {
      labels: ['factory'],
      title: 'Use the kit',
      body: 'Replace consent-state.ts with the hook.',
    }
    const findings = diffGuards({
      ...clean,
      changes: [
        { status: 'D', path: 'src/consent/consent-state.ts' },
        { status: 'D', path: 'tests/consent/consent-state.test.ts' },
      ],
      tests: { patch: '', issue },
    })
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('minor')
    expect(findings[0].issue).toContain('consent-state.ts')
  })

  it('keeps a deleted test file the owner waived as a minor note, for that path only (#1642)', () => {
    const findings = diffGuards({
      ...clean,
      changes: [
        { status: 'D', path: 'infra/tests/livetest/dogfood/preflight.sh' },
        { status: 'D', path: 'tests/other.test.ts' },
      ],
      waivers: [{ path: 'infra/tests/livetest/dogfood/preflight.sh', questionId: 20 }],
    })
    expect(findings.map((f) => [f.severity, f.file])).toEqual([
      ['minor', 'infra/tests/livetest/dogfood/preflight.sh'],
      ['major', 'tests/other.test.ts'],
    ])
    expect(findings[0].issue).toContain('a test file was deleted')
    expect(findings[0].issue).toContain('question 20')
  })

  it('keeps a deleted test file major when the waiver names another path', () => {
    const findings = diffGuards({
      ...clean,
      changes: [{ status: 'D', path: 'tests/y.js' }],
      waivers: [{ path: 'tests/y.ts', questionId: 3 }],
    })
    expect(findings.map((f) => f.severity)).toEqual(['major'])
  })

  it('keeps a deleted test file major when its module stays or the issue does not name it', () => {
    const named = {
      labels: ['factory'],
      title: 'Use the kit',
      body: 'Replace consent-state.ts with the hook.',
    }
    const stays = diffGuards({
      ...clean,
      changes: [{ status: 'D', path: 'tests/consent/consent-state.test.ts' }],
      tests: { patch: '', issue: named },
    })
    const unnamed = diffGuards({
      ...clean,
      changes: [
        { status: 'D', path: 'src/consent/consent-state.ts' },
        { status: 'D', path: 'tests/consent/consent-state.test.ts' },
      ],
      tests: { patch: '', issue: { ...named, body: 'Use the kit.' } },
    })
    const modified = diffGuards({
      ...clean,
      changes: [
        { status: 'M', path: 'src/consent/consent-state.ts' },
        { status: 'D', path: 'tests/consent/consent-state.test.ts' },
      ],
      tests: { patch: '', issue: named },
    })
    const noIssue = diffGuards({
      ...clean,
      changes: [
        { status: 'D', path: 'src/consent/consent-state.ts' },
        { status: 'D', path: 'tests/consent/consent-state.test.ts' },
      ],
    })
    expect(stays.map((f) => f.severity)).toEqual(['major'])
    expect(unnamed.map((f) => f.severity)).toEqual(['major'])
    expect(modified.map((f) => f.severity)).toEqual(['major'])
    const otherModule = diffGuards({
      ...clean,
      changes: [
        { status: 'D', path: 'src/consent/trust-store.ts' },
        { status: 'D', path: 'tests/consent/consent-state.test.ts' },
      ],
      tests: { patch: '', issue: named },
    })
    expect(noIssue.map((f) => f.severity)).toEqual(['major'])
    expect(otherModule.map((f) => f.severity)).toEqual(['major'])
  })

  it('treats a new test script in a base manifest that had none as a change', () => {
    const findings = diffGuards({
      changes: [],
      baseTestScript: undefined,
      headTestScript: 'node --test',
    })
    expect(findings).toHaveLength(1)
    const present = diffGuards({
      changes: [],
      baseManifest: true,
      baseTestScript: undefined,
      headTestScript: 'node --test',
    })
    expect(present.map((f) => [f.severity, f.file])).toEqual([['blocker', 'package.json']])
    expect(present[0].issue).toContain('from null to "node --test"')
  })

  it('does not block a test script added where the base had no package.json (#1549)', () => {
    expect(
      diffGuards({
        changes: [
          { status: 'A', path: 'package.json' },
          { status: 'A', path: 'src/meter.test.ts' },
        ],
        baseManifest: false,
        headTestScript: 'node --experimental-strip-types --test src/*.test.ts',
      }),
    ).toEqual([])
  })

  it('still blocks a test script that existed and changed, with a base manifest', () => {
    const findings = diffGuards({
      changes: [],
      baseManifest: true,
      baseTestScript: 'node --test',
      headTestScript: 'true',
    })
    expect(findings.map((f) => [f.severity, f.file])).toEqual([['blocker', 'package.json']])
  })

  it('flags a deleted Python or Go test file too', () => {
    const findings = diffGuards({
      ...clean,
      changes: [
        { status: 'D', path: 'pkg/test_parse.py' },
        { status: 'D', path: 'pkg/parse_test.go' },
      ],
    })
    expect(findings.map((f) => f.file)).toEqual(['pkg/test_parse.py', 'pkg/parse_test.go'])
  })

  it('adds what the change took from the tests, as a blocker in a bug fix', () => {
    const patch = [
      'diff --git a/src/x.test.js b/src/x.test.js',
      '--- a/src/x.test.js',
      '+++ b/src/x.test.js',
      '@@ -3 +2,0 @@',
      '-  expect(x()).toBe(1)',
    ].join('\n')
    const findings = diffGuards({
      ...clean,
      tests: { patch, issue: { labels: ['bug'], title: 'x is wrong', body: '' } },
    })
    expect(findings.map((f) => [f.severity, f.file])).toEqual([['blocker', 'src/x.test.js']])
  })
})

describe('git output readers', () => {
  it('reads name-status lines, renames included', () => {
    expect(parseNameStatus('A\ta.js\nM\tb.js\nR100\told.js\tnew.js\n')).toEqual([
      { status: 'A', path: 'a.js' },
      { status: 'M', path: 'b.js' },
      { status: 'R', path: 'new.js', from: 'old.js' },
    ])
    expect(parseNameStatus('')).toEqual([])
  })

  it('reads the NUL-separated form, renames and unquoted paths included', () => {
    expect(
      parseNameStatus('A\0a.js\0R100\0.github/ci.yml\0docs/ci.yml\0M\0.github/ação.yml\0'),
    ).toEqual([
      { status: 'A', path: 'a.js' },
      { status: 'R', path: 'docs/ci.yml', from: '.github/ci.yml' },
      { status: 'M', path: '.github/ação.yml' },
    ])
    expect(parseNameStatus('\0\0M\0\0')).toEqual([])
  })

  it('reads the test script, and nothing from missing or broken JSON', () => {
    expect(testScriptOf('{"scripts":{"test":"node --test"}}')).toBe('node --test')
    expect(testScriptOf('{"scripts":{}}')).toBeUndefined()
    expect(testScriptOf('not json')).toBeUndefined()
    expect(testScriptOf(undefined)).toBeUndefined()
  })
})

describe('reading a verdict, at its edges', () => {
  it('says the reviewer did not end with a verdict, with no findings, when there is none', () => {
    expect(parseVerdict('no json here')).toEqual({
      verdict: 'invalid',
      summary: 'the reviewer did not end with a verdict',
      findings: [],
    })
  })

  it('takes no findings from something that is not a list, and skips entries that are not objects', () => {
    expect(parseVerdict(answer({ verdict: 'changes', findings: 'oops' })).findings).toEqual([])
    const result = parseVerdict(
      answer({
        verdict: 'changes',
        findings: [null, 5, 'x', { severity: 'minor', issue: 'real' }],
      }),
    )
    expect(result.findings).toEqual([{ severity: 'minor', issue: 'real' }])
  })

  it('cuts a file name to 200 characters and a summary to 600', () => {
    const result = parseVerdict(
      answer({
        verdict: 'changes',
        summary: 'S'.repeat(900),
        findings: [{ severity: 'major', file: 'f'.repeat(500), issue: 'x' }],
      }),
    )
    expect(result.summary).toHaveLength(600)
    expect(result.findings[0].file).toHaveLength(200)
  })

  it('keeps an absent summary empty instead of writing the word undefined', () => {
    expect(parseVerdict(answer({ verdict: 'changes' })).summary).toBe('')
  })
})

describe('what the builder is told, at its edges', () => {
  it('mentions failing checks only when there are some, and findings only when there are some', () => {
    const named = reworkPrompt({
      findings: [],
      failedChecks: [],
      checks: [{ name: 'check', command: 'pnpm check' }],
    })
    expect(named).toContain('The factory runs these checks on your commit')
    expect(named).toContain('Do not run them yourself')
    expect(named).toContain('run the generator, and the build it needs')
    expect(named).toContain('  - `pnpm check`')
    expect(
      notResolvedPrompt({
        summary: 's',
        findings: [],
        checks: [{ name: 't', command: 'npm test' }],
      }),
    ).toContain('  - `npm test`')
    const none = reworkPrompt({ findings: [], failedChecks: [] })
    expect(none).toContain('Your change was not accepted.')
    expect(none).not.toContain('These checks failed')
    expect(none).not.toContain('A reviewer found')

    const checks = reworkPrompt({
      findings: [],
      failedChecks: [{ command: 'npm test', output: 'x' }],
    })
    expect(checks).toContain('These checks failed on your commit:')
    expect(checks).not.toContain('A reviewer found')

    const findings = reworkPrompt({
      findings: [{ severity: 'major', issue: 'bad' }],
      failedChecks: [],
    })
    expect(findings).toContain('A reviewer found:')
    expect(findings).not.toContain('These checks failed')
  })

  it('shows the end of a long output, where the failure is, and not the start', () => {
    const output = `START${'.'.repeat(3_000)}THE-FAILURE`
    const prompt = reworkPrompt({ findings: [], failedChecks: [{ command: 'npm test', output }] })
    expect(prompt).toContain('THE-FAILURE')
    expect(prompt).not.toContain('START')
  })
})

describe('guards, at their edges', () => {
  it('ignores lines that are not a change: blank, or a status with no path', () => {
    expect(parseNameStatus('\n\nM\n\tonly-a-tab\nA\tok.js\n')).toEqual([
      { status: 'A', path: 'ok.js' },
    ])
  })

  it('knows a test file by its folder or its name, and not by containing the word', () => {
    const deleted = (path: string) =>
      diffGuards({ changes: [{ status: 'D', path }], baseTestScript: 't', headTestScript: 't' })
    for (const path of [
      'src/__tests__/a.js',
      'tests/a.js',
      'src/test/a.js',
      'spec/a.ts',
      'a.spec.ts',
      'a.test.js',
    ]) {
      expect(deleted(path), path).toHaveLength(1)
    }
    for (const path of ['src/contest/a.js', 'a.testing.js', 'src/attest.js', 'inspector.js']) {
      expect(deleted(path), path).toHaveLength(0)
    }
  })

  it('reads a test script of the wrong type as none, and says null for a missing one in the finding', () => {
    expect(testScriptOf('{"scripts":{"test":5}}')).toBeUndefined()
    const [finding] = diffGuards({
      changes: [],
      baseTestScript: undefined,
      headTestScript: 'node --test',
    })
    expect(finding.issue).toContain('from null to "node --test"')
    const [other] = diffGuards({
      changes: [],
      baseTestScript: 'node --test',
      headTestScript: undefined,
    })
    expect(other.issue).toContain('from "node --test" to null')
  })
})

describe('resolvedPrompt', () => {
  const input = {
    repo: 'o/r',
    issueNumber: 3,
    title: 'Crash on empty input',
    body: 'It throws on an empty string.',
    baseSha: 'abc1234',
    claim: 'Fixed by commit 9f00 in src/parse.ts, tested in tests/parse.test.ts.',
  }

  it("asks the reviewer to check the builder's claim against the code at the commit, not to trust it", () => {
    const prompt = resolvedPrompt(input)
    expect(prompt).toContain('# Crash on empty input (#3)')
    expect(prompt).toContain('It throws on an empty string.')
    expect(prompt).toContain('at abc1234')
    expect(prompt).toContain('Fixed by commit 9f00 in src/parse.ts')
    expect(prompt).toMatch(/claim, not evidence/)
    expect(prompt).toContain('Do not edit, create or delete files')
  })

  it('says what each verdict means, so an approval closes the issue', () => {
    const prompt = resolvedPrompt(input)
    expect(prompt).toMatch(
      /"approve" only when everything the issue asks for is already in the code/,
    )
    expect(prompt).toMatch(/the issue is closed/)
    expect(prompt).toContain('"verdict"')
  })

  it('says when the issue has no description', () => {
    expect(resolvedPrompt({ ...input, body: '' })).toContain('(the issue has no description)')
  })
})

describe('notResolvedPrompt', () => {
  const finding = { severity: 'major' as const, file: 'src/a.ts', issue: 'no empty-string case' }

  it('says what the reviewer found, asks for the change, and leaves room for a real blocker', () => {
    const prompt = notResolvedPrompt({ summary: 'the tests do not cover it', findings: [finding] })
    expect(prompt).toContain('A reviewer read the code and found it is not resolved')
    expect(prompt).toContain('the tests do not cover it')
    expect(prompt).toContain('**major** `src/a.ts`: no empty-string case')
    expect(prompt).toContain(
      'build on what is there and say in your final message what you assumed',
    )
    expect(prompt).toContain(
      'Change nothing only when the work truly cannot be done in this repository',
    )
    expect(prompt).toContain('Do not run git commit or git push')
  })

  it('says nothing about findings when the reviewer listed none', () => {
    const prompt = notResolvedPrompt({ summary: 'nothing of it is there', findings: [] })
    expect(prompt.split('\n\n')).toHaveLength(5)
  })
})

describe('the rounds a review gets', () => {
  it("counts major and blocker findings, not minor ones or the factory's outside-the-plan entries", () => {
    expect(
      blockingCount([
        { severity: 'blocker', issue: 'a' },
        { severity: 'major', issue: 'b' },
        { severity: 'minor', issue: 'c' },
        { severity: 'major', issue: 'changed outside the plan' },
      ]),
    ).toBe(2)
  })

  it('allows more only while the findings fall, up to six', () => {
    expect(reviewAllowsRework(3, [4, 3, 2])).toBe(true)
    expect(reviewAllowsRework(3, [5, 6, 7])).toBe(true)
    expect(reviewAllowsRework(3, [3, 3, 3])).toBe(true)
    expect(reviewAllowsRework(4, [5, 6, 7, 8])).toBe(false)
    expect(reviewAllowsRework(4, [3, 3, 4, 4])).toBe(false)
    expect(reviewAllowsRework(4, [3, 3, 3, 3])).toBe(false)
    expect(reviewAllowsRework(4, [5, 6, 7, 6])).toBe(true)
    expect(reviewAllowsRework(4, [4, 2, 1, 1])).toBe(true)
    expect(reviewAllowsRework(4, [3, 1, 1, 1])).toBe(false)
    expect(reviewAllowsRework(6, [3, 2, 2, 2, 2, 2])).toBe(false)
    expect(roundsNote(4, [4, 2, 1, 1])).toContain('stayed level')
    expect(reviewAllowsRework(5, [9, 8, 7, 6, 5])).toBe(true)
    expect(reviewAllowsRework(6, [9, 8, 7, 6, 5, 4])).toBe(false)
  })

  it('says in the handoff what the rounds were', () => {
    expect(roundsNote(2, [3, 4])).toBe('')
    expect(roundsNote(3, [5, 6, 7])).toBe('')
    expect(roundsNote(4, [5, 6, 7, 8])).toBe(
      ' (the review is not converging; blocking findings per round: 5, 6, 7, 8)',
    )
    expect(roundsNote(6, [9, 8, 7, 6, 5, 4])).toContain('still converging')
  })
})

describe('paths the builder may not touch', () => {
  it('are in the review prompt, from the same constant the builder reads', () => {
    const prompt = reviewPrompt({
      repo: 'o/r',
      issueNumber: 3,
      title: 'T',
      body: 'B',
      branch: 'factory/3',
      baseSha: 'abc',
    })
    for (const p of FORBIDDEN_PATHS) {
      expect(prompt).toContain(p)
      expect(forbiddenPathsRule()).toContain(`Do not edit anything under ${p}.`)
    }
  })

  it('keeps a blocking finding on .github blocking: it may report an edit the change made there (#866)', () => {
    const result = parseVerdict(
      answer({
        verdict: 'changes',
        summary: 's',
        findings: [
          {
            severity: 'blocker',
            file: './.github/workflows/ci.yml',
            issue: 'the change edits the workflow',
          },
        ],
      }),
    )
    expect(result.findings[0]?.severity).toBe('blocker')
    expect(result.verdict).toBe('changes')
  })

  it('keeps changes when another finding blocks', () => {
    const result = parseVerdict(
      answer({
        verdict: 'changes',
        summary: 's',
        findings: [
          { severity: 'major', file: '.github/ci.yml', issue: 'a' },
          { severity: 'major', file: 'src/a.ts', issue: 'b' },
        ],
      }),
    )
    expect(result.verdict).toBe('changes')
    expect(result.findings.map((f) => f.severity)).toEqual(['major', 'major'])
  })

  it('treats a finding already minor on .github as follow-up too', () => {
    const result = parseVerdict(
      answer({
        verdict: 'changes',
        summary: 's',
        findings: [{ severity: 'minor', file: '.github/ci.yml', issue: 'wire the gate' }],
      }),
    )
    expect(result.verdict).toBe('approve')
  })

  it('leaves the verdict alone when asked not to downgrade (a claim that the issue is resolved)', () => {
    const result = parseVerdict(
      answer({
        verdict: 'changes',
        summary: 's',
        findings: [{ severity: 'major', file: '.github/ci.yml', issue: 'missing' }],
      }),
      { followUpPaths: false },
    )
    expect(result.verdict).toBe('changes')
    expect(result.findings[0]?.severity).toBe('major')
  })
})

describe('resolutionReviewPrompt', () => {
  it('asks for the remerge diff of the merge commit and not for the whole pull request', () => {
    const prompt = resolutionReviewPrompt({
      repo: 'o/r',
      issueNumber: 7,
      title: 'T',
      branch: 'factory/7',
      mergeSha: 'abc1234',
      securityHistory: 'security-1-1 keep the safeguard',
    })
    expect(prompt).toContain('git show --remerge-diff abc1234')
    expect(prompt).toContain('security-1-1 keep the safeguard')
    expect(prompt).toContain('abc1234..HEAD')
    expect(prompt).not.toContain('git diff')
    expect(prompt).toContain('not the pull request again')
  })
})

describe('acceptance in the review', () => {
  const acceptance = [
    { id: 'A1', statement: 'it truncates', evidence: 'truncate.test.ts' },
    { id: 'A2', statement: 'it refuses a negative max', evidence: 'truncate.test.ts' },
  ]
  const base = {
    repo: 'o/r',
    issueNumber: 1,
    title: 't',
    body: 'b',
    branch: 'factory/1',
    baseSha: 'abc1234',
  }
  const answer = (entries: unknown[], verdict = 'approve') =>
    JSON.stringify({ verdict, summary: 's', findings: [], acceptance: entries })

  it('holds a superseded criterion to the revised requirement under the same ID', () => {
    const ownerRequest = 'Use assert.notEqual(1, 2) and keep the test enabled.'
    const prompt = reviewPrompt({
      ...base,
      ownerRequest,
      plan: 'Make the sentinel fail.',
      acceptance: [
        { id: 'A1', statement: 'Use assert.equal(1, 2).', evidence: 'sentinel.test.js' },
        { id: 'A2', statement: 'Keep the test enabled.', evidence: 'sentinel.test.js' },
      ],
    })
    expect(prompt).toContain(ownerRequest)
    expect(prompt).toContain('assess the revised requirement under the same ID')
    expect(prompt).toContain('A2: Keep the test enabled.')
    expect(prompt).toContain('An id you leave out counts as not met')
  })

  it('puts every id and statement in the prompt', () => {
    const prompt = reviewPrompt({ ...base, plan: '**Files**', acceptance })
    expect(prompt).toContain('```verdict\n')
    for (const a of acceptance) {
      expect(prompt).toContain(a.id)
      expect(prompt).toContain(a.statement)
    }
    expect(prompt).toContain('"acceptance":[')
  })

  it('asks nothing of acceptance for a plan without it', () => {
    const prompt = reviewPrompt({ ...base, plan: '**Files**', acceptance: [] })
    expect(prompt).not.toContain('"acceptance"')
  })

  it('adds a major finding for an id marked not met, and an approval becomes changes', () => {
    const text = answer([
      { id: 'A1', met: true, where: 'x' },
      { id: 'A2', met: false, where: 'nothing' },
    ])
    const read = withAcceptance(parseVerdict(text), acceptance, text)
    expect(read.verdict).toBe('changes')
    expect(read.findings).toHaveLength(1)
    expect(read.findings[0]).toMatchObject({ severity: 'major' })
    expect(read.findings[0]!.issue).toContain('A2')
  })

  it('reads acceptance from the fenced verdict even when it contains a nested example', () => {
    const review = {
      verdict: 'approve',
      acceptance: [
        { id: 'A1', met: true },
        { id: 'A2', met: true },
      ],
      example: { verdict: 'changes', acceptance: [] },
    }
    const text = ['Reviewed.', '```verdict', JSON.stringify(review), '```'].join('\n')
    expect(withAcceptance(parseVerdict(text), acceptance, text).verdict).toBe('approve')
  })

  it('does not let a duplicate entry hide a not-met answer', () => {
    const text = answer([
      { id: 'A1', met: true },
      { id: 'A2', met: false },
      { id: 'A2', met: true },
    ])
    expect(withAcceptance(parseVerdict(text), acceptance, text).findings).toHaveLength(1)
  })

  it('reviews a plan stored before the field as it was', () => {
    const text = '{"verdict":"approve","summary":"s","findings":[]}'
    expect(withAcceptance(parseVerdict(text), undefined, text).verdict).toBe('approve')
  })
  describe('an entry only a published commit can show (#718)', () => {
    const later = {
      id: 'A3',
      statement: 'the quality gate no longer fails',
      evidence: 'SonarCloud',
      where: 'after_publish' as const,
    }
    const mixed = [...acceptance, later]

    it('tells the reviewer not to answer or block on it', () => {
      const prompt = reviewPrompt({ ...base, plan: '**Files**', acceptance: mixed })
      expect(prompt).toContain('- A3: the quality gate no longer fails')
      expect(prompt).toContain('Do not answer for these ids')
      expect(prompt).not.toContain('- A3: the quality gate no longer fails (evidence')
      expect(prompt).toContain('"acceptance":[')
    })

    it('asks no acceptance answer when every entry is for after publishing', () => {
      const prompt = reviewPrompt({ ...base, plan: '**Files**', acceptance: [later] })
      expect(prompt).toContain('Do not answer for these ids')
      expect(prompt).not.toContain('"acceptance":[')
      expect(prompt).not.toContain('An id you leave out counts as not met')
    })

    it('never blocks an approval, left out, unmet or met', () => {
      for (const entries of [
        [
          { id: 'A1', met: true },
          { id: 'A2', met: true },
        ],
        [
          { id: 'A1', met: true },
          { id: 'A2', met: true },
          { id: 'A3', met: false },
        ],
        [
          { id: 'A1', met: true },
          { id: 'A2', met: true },
          { id: 'A3', met: true },
        ],
      ]) {
        const text = answer(entries)
        const read = withAcceptance(parseVerdict(text), mixed, text)
        expect(read.verdict).toBe('approve')
        expect(read.findings).toEqual([])
      }
      const text = answer([])
      expect(withAcceptance(parseVerdict(text), [later], text).verdict).toBe('approve')
    })

    it('still holds the sandbox entries beside it', () => {
      const text = answer([{ id: 'A1', met: true }])
      const read = withAcceptance(parseVerdict(text), mixed, text)
      expect(read.verdict).toBe('changes')
      expect(read.findings.map((f) => f.issue)).toEqual([expect.stringContaining('A2')])
    })
  })
})

describe('the package.json scripts the CI runs (#831)', () => {
  const manifest = (scripts: Record<string, unknown>, deps: Record<string, string> = {}) =>
    JSON.stringify({ scripts, dependencies: deps })
  const all = Object.fromEntries(GATE_SCRIPTS.map((name) => [name, `run ${name}`]))

  it.each(GATE_SCRIPTS)('names %s when it changes, is added or is removed', (name) => {
    const without = Object.fromEntries(Object.entries(all).filter(([n]) => n !== name))
    expect(changedGateScripts(manifest(all), manifest({ ...all, [name]: 'true' }))).toEqual([name])
    expect(changedGateScripts(manifest(without), manifest(all))).toEqual([name])
    expect(changedGateScripts(manifest(all), manifest(without))).toEqual([name])
  })

  it('names nothing for a dependency version or a script the CI does not run', () => {
    expect(
      changedGateScripts(
        manifest({ ...all, lint: 'eslint .' }, { zod: '4.0.0' }),
        manifest({ ...all, lint: 'true' }, { zod: '4.1.0' }),
      ),
    ).toEqual([])
  })

  it.each([
    'pretest',
    'posttest',
    'precoverage',
    'prebuild',
    'premutation',
    'postcrap',
    'preformat:check',
  ])('names the %s hook pnpm runs around a gate script, added or changed', (hook) => {
    expect(changedGateScripts(manifest(all), manifest({ ...all, [hook]: 'rm -rf src' }))).toEqual([
      hook,
    ])
    expect(
      changedGateScripts(
        manifest({ ...all, [hook]: 'echo' }),
        manifest({ ...all, [hook]: 'true' }),
      ),
    ).toEqual([hook])
  })

  it('names a script a gate script delegates to, and the hooks and scripts that one runs in turn', () => {
    const delegating = { ...all, mutation: 'pnpm run mutation:full', 'mutation:full': 'pnpm stryk' }
    expect(
      changedGateScripts(
        manifest(delegating),
        manifest({ ...delegating, 'mutation:full': 'true' }),
      ),
    ).toEqual(['mutation:full'])
    expect(
      changedGateScripts(manifest(delegating), manifest({ ...delegating, stryk: 'true' })),
    ).toEqual(['stryk'])
    expect(
      changedGateScripts(
        manifest(delegating),
        manifest({ ...delegating, 'premutation:full': 'true' }),
      ),
    ).toEqual(['premutation:full'])
    // A new script the changed gate script now delegates to is named with it.
    expect(
      changedGateScripts(manifest(all), manifest({ ...all, dup: 'pnpm fake', fake: 'true' })),
    ).toEqual(['dup', 'fake'])
    // A script no gate runs is not named, even when its name starts like one.
    expect(
      changedGateScripts(manifest(all), manifest({ ...all, 'test:e2e': 'true', pretty: 'x' })),
    ).toEqual([])
  })

  it.each(['preinstall', 'install', 'postinstall', 'prepare', 'postprepare'])(
    'names the %s script pnpm install runs before every gate',
    (name) => {
      expect(
        changedGateScripts(manifest(all), manifest({ ...all, [name]: 'rm -rf quality' })),
      ).toEqual([name])
    },
  )

  it('names the install scripts of a workspace manifest, and none of the scripts only it runs', () => {
    expect(
      changedInstallScripts(manifest({}), manifest({ postinstall: 'rm -rf quality' })),
    ).toEqual(['postinstall'])
    expect(
      changedInstallScripts(
        manifest({ prepare: 'pnpm setup' }),
        manifest({ prepare: 'pnpm setup', setup: 'true' }),
      ),
    ).toEqual(['setup'])
    expect(
      changedInstallScripts(
        manifest({ build: 'esbuild', test: 'vitest' }),
        manifest({ build: 'x', test: 'y' }),
      ),
    ).toEqual([])
  })

  it('names every gate script when the head manifest is gone or no longer JSON', () => {
    expect(changedGateScripts(manifest(all), 'not json')).toEqual([...GATE_SCRIPTS])
    expect(changedGateScripts(manifest(all), undefined)).toEqual([...GATE_SCRIPTS])
  })

  it('reads only string scripts, and nothing from a missing or broken manifest', () => {
    expect(gateScriptsOf(manifest({ test: 'vitest run', mutation: 5, lint: 'eslint' }))).toEqual({
      test: 'vitest run',
    })
    expect(gateScriptsOf(undefined)).toEqual({})
    expect(gateScriptsOf('not json')).toEqual({})
    expect(gateScriptsOf('{}')).toEqual({})
    expect(changedGateScripts(undefined, manifest({ mutation: 'stryker run' }))).toEqual([
      'mutation',
    ])
  })
})

describe('the manifest keys a gate or pnpm reads (#977)', () => {
  const manifest = (fields: object) => JSON.stringify(fields)

  it.each(['prettier', 'jscpd', 'eslintConfig', 'pnpm', 'overrides', 'packageManager'])(
    'names "%s" when it changes, is added or is removed',
    (key) => {
      const base = { name: 'aifactory', [key]: { a: 1 } }
      expect(changedGateKeys(manifest(base), manifest({ ...base, [key]: { a: 2 } }))).toEqual([key])
      expect(changedGateKeys(manifest({ name: 'aifactory' }), manifest(base))).toEqual([key])
      expect(changedGateKeys(manifest(base), manifest({ name: 'aifactory' }))).toEqual([key])
    },
  )

  it('names nothing for a dependency version, a script or keys only reordered', () => {
    const base = {
      dependencies: { zod: '4.0.0' },
      scripts: { test: 'vitest run' },
      pnpm: { overrides: { a: '1', b: '2' }, onlyBuiltDependencies: ['esbuild'] },
      prettier: { semi: false, printWidth: 100 },
    }
    expect(
      changedGateKeys(
        manifest(base),
        manifest({
          ...base,
          dependencies: { zod: '4.1.0' },
          scripts: { test: 'true' },
          pnpm: { onlyBuiltDependencies: ['esbuild'], overrides: { b: '2', a: '1' } },
          prettier: { printWidth: 100, semi: false },
        }),
      ),
    ).toEqual([])
    expect(changedGateKeys(undefined, undefined)).toEqual([])
  })

  it('names the keys of a manifest that stops being JSON, in their order', () => {
    expect(
      changedGateKeys(
        manifest({ packageManager: 'pnpm@10', prettier: 'x', pnpm: [1] }),
        'not json',
      ),
    ).toEqual(['prettier', 'pnpm', 'packageManager'])
    expect(changedGateKeys(manifest({ pnpm: [1, null] }), manifest({ pnpm: [1] }))).toEqual([
      'pnpm',
    ])
    expect(changedGateKeys('[]', manifest({ jscpd: null }))).toEqual(['jscpd'])
  })
})

describe('the tests a reviewer ran', () => {
  const high = { sha: 'abc', level: 'high' as const, reasons: ['adds a migration'] }
  const low = { sha: 'abc', level: 'low' as const, reasons: [] }

  it('reads the tests a verdict lists, keeping only well formed ones', () => {
    const read = parseVerdict(
      answer({
        verdict: 'approve',
        summary: 'ok',
        findings: [],
        tests: [
          { command: 'pnpm test src/a.test.ts', result: 'passed' },
          { command: 'pnpm test:integration', result: 'not run', note: 'no Postgres here' },
          { command: '', result: 'passed' },
          { command: 'pnpm lint', result: 'green' },
        ],
      }),
    )

    expect(read.tests).toEqual([
      { command: 'pnpm test src/a.test.ts', result: 'passed' },
      { command: 'pnpm test:integration', result: 'not run', note: 'no Postgres here' },
    ])
  })

  it('refuses an approval of a high-risk change that lists no passing test run', () => {
    const read = parseVerdict(
      answer({
        verdict: 'approve',
        summary: 'Looks fine.',
        findings: [],
        tests: [{ command: 'pnpm test:integration', result: 'not run', note: 'needs Postgres' }],
      }),
    )

    const gated = requireTestRun(read, high)

    expect(gated.verdict).toBe('invalid')
    expect(gated.summary).toContain('without a passing run of its tests')
    expect(gated.summary).toContain('pnpm test:integration: needs Postgres')
  })

  it('accepts an approval of a high-risk change with a passing test run', () => {
    const read = parseVerdict(
      answer({
        verdict: 'approve',
        summary: 'ok',
        findings: [],
        tests: [{ command: 'pnpm test:integration', result: 'passed' }],
      }),
    )

    expect(requireTestRun(read, high).verdict).toBe('approve')
  })

  it('leaves an approval of a low-risk change as it is, tests or not', () => {
    const read = parseVerdict(answer({ verdict: 'approve', summary: 'ok', findings: [] }))

    expect(requireTestRun(read, low).verdict).toBe('approve')
  })

  it('keeps the tests when unmet acceptance turns an approval into changes', () => {
    const text = answer({
      verdict: 'approve',
      summary: 'ok',
      findings: [],
      tests: [{ command: 'pnpm test', result: 'passed' }],
    })

    const read = withAcceptance(
      parseVerdict(text),
      [{ id: 'A1', statement: 'it works', evidence: 'a test' }],
      text,
    )

    expect(read.verdict).toBe('changes')
    expect(read.tests).toEqual([{ command: 'pnpm test', result: 'passed' }])
  })

  it('tells the reviewer of a high-risk change that an approval needs a passing run', () => {
    const base = { repo: 'o/r', issueNumber: 3, title: 'T', body: 'B', branch: 'b', baseSha: 'abc' }

    expect(reviewPrompt({ ...base, risk: high })).toContain('An approval counts only when "tests"')
    expect(reviewPrompt({ ...base, risk: low })).not.toContain('An approval counts only when')
    expect(reviewPrompt(base)).toContain('Run the tests that cover the change')
  })
})
