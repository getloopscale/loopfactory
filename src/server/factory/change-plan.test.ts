import { describe, expect, it } from 'vitest'

import {
  givenPlanPrompt,
  changePlanPrompt,
  implementPlanPrompt,
  parseChangePlan,
  parseNewChangePlan,
  planAgainPrompt,
  renderChangePlan,
  unplannedFiles,
  withWaivers,
  type ChangePlan,
} from './change-plan'
import { SUMMARY_RULE } from './harness'

const plan: ChangePlan = {
  acceptance: [{ id: 'A1', statement: 'a negative max is refused', evidence: 'truncate.test.ts' }],
  files: [
    { path: 'src/truncate.ts', why: 'the function' },
    { path: 'src/truncate.test.ts', why: 'the tests' },
  ],
  order: ['write the failing test', 'make it pass'],
  risks: ['callers that pass a negative max'],
  proof: ['src/truncate.test.ts covers max=0 and a negative max'],
  outOfScope: ['the CLI flag'],
}

describe('parseChangePlan', () => {
  it('reads the plan the agent ended with', () => {
    expect(parseChangePlan(`I read the code.\n${JSON.stringify(plan)}`)).toEqual(plan)
  })

  it('takes the last plan when the answer holds more than one JSON object', () => {
    const early = { ...plan, files: [{ path: 'old.ts', why: 'x' }] }
    expect(parseChangePlan(`${JSON.stringify(early)}\nthen\n${JSON.stringify(plan)}`)).toEqual(plan)
  })

  it('accepts a plan that changes no file, since the code may already do it', () => {
    const empty = { ...plan, files: [] }
    expect(parseChangePlan(JSON.stringify(empty))?.files).toEqual([])
  })

  it('reads plain strings as files and fills the lists the agent left out', () => {
    expect(parseChangePlan('{"files":["src/a.ts"]}')).toEqual({
      acceptance: [],
      files: [{ path: 'src/a.ts', why: '' }],
      order: [],
      risks: [],
      proof: [],
      outOfScope: [],
    })
  })

  it('drops entries that are not text, and paths that try to leave the repository', () => {
    const read = parseChangePlan(
      JSON.stringify({
        files: [{ path: '../etc/passwd' }, { path: '/abs' }, { path: 3 }, { path: 'ok.ts' }],
        order: [1, 'a'],
      }),
    )
    expect(read?.files).toEqual([{ path: 'ok.ts', why: '' }])
    expect(read?.order).toEqual(['a'])
  })

  it('drops a file that is null or has an empty path, and blank items', () => {
    const read = parseChangePlan(
      JSON.stringify({ files: [null, { path: '' }, { path: 'a.ts' }], risks: ['  ', 'r'] }),
    )
    expect(read?.files).toEqual([{ path: 'a.ts', why: '' }])
    expect(read?.risks).toEqual(['r'])
  })

  it('keeps thirty items of a list and cuts a long reason', () => {
    const read = parseChangePlan(
      JSON.stringify({
        files: [{ path: 'a.ts', why: 'w'.repeat(900) }],
        order: Array.from({ length: 40 }, (_, i) => `step ${i}`),
      }),
    )
    expect(read?.order).toHaveLength(30)
    expect(read?.files[0].why).toHaveLength(500)
  })

  it('cuts what is too long to read', () => {
    const many = {
      files: Array.from({ length: 300 }, (_, i) => `f${i}.ts`),
      risks: ['r'.repeat(2_000)],
    }
    const read = parseChangePlan(JSON.stringify(many))
    expect(read?.files).toHaveLength(200)
    expect(read?.risks[0]).toHaveLength(500)
  })

  it('says there is no plan when the answer has none', () => {
    expect(parseChangePlan('I could not decide.')).toBeUndefined()
    expect(parseChangePlan('{"verdict":"approve"}')).toBeUndefined()
    expect(parseChangePlan('{"files":"src/a.ts"}')).toBeUndefined()
  })
})

describe('unplannedFiles', () => {
  it('lists the changed files the plan does not name', () => {
    expect(unplannedFiles(['src/truncate.ts', 'src/other.ts'], plan)).toEqual(['src/other.ts'])
  })

  it('takes a path that ends in a slash as a directory', () => {
    const dir = { ...plan, files: [{ path: 'src/cli/', why: '' }] }
    expect(unplannedFiles(['src/cli/a.ts', 'src/cli/deep/b.ts', 'src/clix.ts'], dir)).toEqual([
      'src/clix.ts',
    ])
  })

  it('reads * as any name within a folder and ** as any depth', () => {
    const globs = {
      ...plan,
      files: [
        { path: 'tests/*.test.ts', why: '' },
        { path: 'docs/**', why: '' },
      ],
    }
    expect(
      unplannedFiles(
        ['tests/a.test.ts', 'tests/deep/b.test.ts', 'docs/x/y.md', 'docsx/z.md'],
        globs,
      ),
    ).toEqual(['tests/deep/b.test.ts', 'docsx/z.md'])
  })

  it('takes a dot in a path as a dot', () => {
    const dotted = { ...plan, files: [{ path: 'a.ts', why: '' }] }
    expect(unplannedFiles(['abts'], dotted)).toEqual(['abts'])
  })

  it('does not take a file that only starts like a lockfile for one', () => {
    expect(unplannedFiles(['pnpm-lock.yaml.orig'], plan)).toEqual(['pnpm-lock.yaml.orig'])
  })

  it('leaves out lockfiles, which follow from the manifest', () => {
    expect(
      unplannedFiles(
        [
          'pnpm-lock.yaml',
          'pkg/package-lock.json',
          'yarn.lock',
          'go.sum',
          'Cargo.lock',
          'uv.lock',
          'poetry.lock',
        ],
        plan,
      ),
    ).toEqual([])
  })

  it('is empty when every change is planned', () => {
    expect(unplannedFiles(['src/truncate.test.ts'], plan)).toEqual([])
  })
})

describe('the prompts', () => {
  const input = {
    repo: 'paulo/app',
    issueNumber: 7,
    title: 'Add truncate',
    body: 'Write truncate(text, max).',
    branch: 'factory/7',
  }

  it('asks for a plan before any change, with the issue and the shape of the answer', () => {
    const prompt = changePlanPrompt(input)
    expect(prompt).toContain('# Add truncate (#7)')
    expect(prompt).toContain('Do not create, edit or delete any file')
    expect(prompt).toContain('"outOfScope"')
  })

  it('keeps the questions for the implementation turn', () => {
    expect(changePlanPrompt(input)).toContain('Do not ask a question in this turn')
  })

  it('says, when it asks again, that no plan was read', () => {
    expect(planAgainPrompt()).toContain('one JSON object')
  })

  it('tells the builder to hold to the plan and to say why it left it', () => {
    const prompt = implementPlanPrompt({ discarded: false, askQuestions: false })
    expect(prompt).toContain('Implement the plan')
    expect(prompt).toContain('say why')
    expect(prompt.split('\n\n')).toHaveLength(3)
  })

  it('has the builder ask a decision the plan left open, not take its option (#1792)', () => {
    for (const askQuestions of [undefined, true]) {
      const prompt = implementPlanPrompt({ discarded: false, askQuestions })
      expect(prompt).toContain('If the plan leaves undecided a decision only a person can make')
      expect(prompt).toContain('`QUESTION:`')
      expect(prompt.split('\n\n')).toHaveLength(4)
    }
  })

  it('asks nothing of the open decisions when nobody is there to answer', () => {
    expect(implementPlanPrompt({ discarded: false, askQuestions: false })).not.toContain(
      'If the plan leaves undecided',
    )
  })

  it('says so when the edits made while planning were thrown away', () => {
    expect(implementPlanPrompt({ discarded: true })).toContain('discarded')
  })
})

describe('the plan another agent wrote', () => {
  const plan = {
    files: [{ path: 'src/a.ts', why: 'the parser' }],
    order: ['write the test'],
    risks: ['the cache'],
    proof: ['npm test'],
    outOfScope: ['the CLI'],
  }
  const input = { repo: 'o/r', issueNumber: 7, title: 'Fix it', body: 'Body', branch: 'factory/7' }

  it('gives the builder the issue, the rules and the plan, and names who wrote it', () => {
    const prompt = givenPlanPrompt(input, plan, 'codex')
    expect(prompt).toContain('Fix it')
    expect(prompt).toContain('# The plan')
    expect(prompt).toContain('codex read the code and wrote this plan')
    expect(prompt).toContain('`src/a.ts`')
  })

  it('has the builder account in its summary for each thing the issue asks (#1850)', () => {
    const given = givenPlanPrompt(input, plan, 'codex')
    expect(given).toContain(`- ${SUMMARY_RULE}\n`)
    expect(given).not.toContain('- Finish with a short summary of what you changed.\n')
    for (const askQuestions of [false, true]) {
      expect(implementPlanPrompt({ discarded: false, askQuestions }).split('\n\n').at(-1)).toBe(
        SUMMARY_RULE,
      )
    }
  })

  it('asks the builder to hold to the plan and to say why it leaves it', () => {
    const prompt = givenPlanPrompt(input, plan, 'codex')
    expect(prompt).toContain('Hold to the files the plan names')
    expect(prompt).toContain('say why in your final summary')
  })

  it('has the builder ask a decision the plan left open (#1792)', () => {
    expect(givenPlanPrompt(input, plan, 'codex')).toContain(
      'If the plan leaves undecided a decision only a person can make',
    )
    expect(givenPlanPrompt({ ...input, askQuestions: true }, plan, 'codex')).toContain(
      'If the plan leaves undecided',
    )
  })

  it('asks nothing of the open decisions when questions are off', () => {
    expect(givenPlanPrompt({ ...input, askQuestions: false }, plan, 'codex')).not.toContain(
      'If the plan leaves undecided',
    )
  })

  it('lets the builder correct a plan that is wrong about the code, saying so', () => {
    expect(givenPlanPrompt(input, plan, 'codex')).toContain(
      'When the code shows the plan is wrong about something',
    )
  })
})

describe('renderChangePlan', () => {
  it('shows each part of the plan', () => {
    expect(renderChangePlan(plan)).toBe(
      [
        '**Acceptance**',
        '',
        '- **A1**: a negative max is refused (evidence: truncate.test.ts)',
        '',
        '**Files**',
        '',
        '- `src/truncate.ts`: the function',
        '- `src/truncate.test.ts`: the tests',
        '',
        '**Order**',
        '',
        '1. write the failing test',
        '2. make it pass',
        '',
        '**Risks**',
        '',
        '- callers that pass a negative max',
        '',
        '**Proof**',
        '',
        '- src/truncate.test.ts covers max=0 and a negative max',
        '',
        '**Out of scope**',
        '',
        '- the CLI flag',
      ].join('\n'),
    )
  })

  it('says when the plan changes no file, and leaves out the empty parts', () => {
    expect(
      renderChangePlan({
        files: [{ path: 'a.ts', why: '' }],
        order: [],
        risks: [],
        proof: [],
        outOfScope: [],
      }),
    ).toBe('**Files**\n\n- `a.ts`')
    expect(
      renderChangePlan({ files: [], order: [], risks: [], proof: [], outOfScope: [] }),
    ).toContain('No file')
  })
})

describe('acceptance', () => {
  it('reads the entries and drops one without an id or a statement', () => {
    const read = parseChangePlan(
      JSON.stringify({
        files: [],
        acceptance: [
          { id: 'A1', statement: 'it truncates', evidence: 'a test' },
          { statement: 'no id' },
          { id: 'A3' },
          { id: 'A4', statement: '  ' },
          'text',
        ],
      }),
    )
    expect(read?.acceptance).toEqual([{ id: 'A1', statement: 'it truncates', evidence: 'a test' }])
  })

  it('reads a plan with none, as a plan stored before the field', () => {
    expect(parseChangePlan('{"files":[]}')?.acceptance).toEqual([])
  })

  it('is no plan for a new planning turn when the list is empty', () => {
    expect(parseNewChangePlan('{"files":[]}')).toBeUndefined()
    expect(parseNewChangePlan(JSON.stringify(plan))).toEqual(plan)
  })

  it('is asked for and rendered', () => {
    expect(changePlanPrompt({} as never)).toContain('"acceptance"')
    expect(planAgainPrompt()).toContain('"acceptance"')
    expect(renderChangePlan(plan)).toContain(
      '- **A1**: a negative max is refused (evidence: truncate.test.ts)',
    )
    expect(renderChangePlan({ ...plan, acceptance: undefined })).not.toContain('Acceptance')
  })
})

describe('acceptance only a published commit can show (#718)', () => {
  const later = {
    id: 'A2',
    statement: 'the quality gate no longer fails',
    evidence: 'SonarCloud',
    where: 'after_publish' as const,
  }

  it('reads "after_publish" and treats any other or missing value as the sandbox', () => {
    const read = parseChangePlan(
      JSON.stringify({
        files: [],
        acceptance: [
          { id: 'A1', statement: 's', evidence: 'e', where: 'sandbox' },
          { id: 'A2', statement: 's', evidence: 'e', where: 'after_publish' },
          { id: 'A3', statement: 's', evidence: 'e', where: 'later' },
          { id: 'A4', statement: 's', evidence: 'e' },
        ],
      }),
    )
    expect(read?.acceptance?.map((a) => a.where)).toEqual([
      undefined,
      'after_publish',
      undefined,
      undefined,
    ])
  })

  it('is no plan for a new planning turn when no entry is for the sandbox', () => {
    expect(parseNewChangePlan(JSON.stringify({ ...plan, acceptance: [later] }))).toBeUndefined()
    const mixed = { ...plan, acceptance: [...plan.acceptance!, later] }
    expect(parseNewChangePlan(JSON.stringify(mixed))).toEqual(mixed)
  })

  it('is asked of the planner', () => {
    expect(changePlanPrompt({} as never)).toContain('"after_publish"')
    expect(planAgainPrompt()).toContain('"sandbox"')
  })

  it('is rendered as something to confirm after publishing, not as acceptance', () => {
    const text = renderChangePlan({ ...plan, acceptance: [...plan.acceptance!, later] })
    expect(text).toContain('**To confirm after publishing**')
    expect(text).toContain('- [ ] **A2**: the quality gate no longer fails')
    expect(text).not.toContain('**A2**: the quality gate no longer fails (evidence')
    expect(renderChangePlan(plan)).not.toContain('after publishing')
  })
})

describe('acceptance the owner waived (#1684)', () => {
  const twoEntries: ChangePlan = {
    ...plan,
    acceptance: [
      { id: 'A1', statement: 'it truncates', evidence: 'truncate.test.ts' },
      { id: 'A17', statement: 'the CI workflow runs the tests', evidence: 'ci.yml' },
    ],
  }

  it('marks only the waived ids, the latest note winning', () => {
    const marked = withWaivers(twoEntries, [
      { id: 'A17', note: 'first' },
      { id: 'A17', note: 'a person adds ci.yml later' },
    ])
    expect(marked.acceptance).toEqual([
      twoEntries.acceptance![0],
      { ...twoEntries.acceptance![1], waived: 'a person adds ci.yml later' },
    ])
    expect(withWaivers(twoEntries, [])).toBe(twoEntries)
  })

  it('lists a waived entry in the pull request as waived by the owner, with the note', () => {
    const text = renderChangePlan(
      withWaivers(twoEntries, [{ id: 'A17', note: 'Deliver without\nthe workflow.' }]),
    )
    expect(text).toContain('**Waived by the owner**')
    expect(text).toContain(
      '- **A17**: the CI workflow runs the tests (the owner: Deliver without the workflow.)',
    )
    expect(text).not.toContain('(evidence: ci.yml)')
    expect(text).toContain('- **A1**: it truncates (evidence: truncate.test.ts)')
    expect(renderChangePlan(twoEntries)).not.toContain('Waived')
  })
})
