import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  AGENT_CONFIGURATION,
  CHECK_IMPLEMENTATION,
  agentConfigurationChanged,
  kindOf,
  markQuick,
  selectCandidates,
  drawHeldOut,
  type Candidate,
  type EvalCase,
  FACTORY_REPOSITORY,
  isFactoryRepository,
  heldForEvaluation,
  heldForReview,
  ownRepository,
  REVIEW_CONFIGURATION,
  reviewConfigurationChanged,
} from './cases'
import { namingWeakness } from './compare'

const candidate = (taskId: number, repository: string, durationMs = 600_000): Candidate => ({
  taskId,
  repository,
  issueNumber: taskId,
  firstSha: `sha${taskId}`,
  mergedSha: `merged${taskId}`,
  costUsd: 0.4,
  durationMs,
  attempts: 1,
  checks: [{ name: 'tests', command: 'pnpm test' }],
})

/** The repositories the tests' pools use, all public. */
const everyRepository: ReadonlySet<string> = new Set(['o/a', 'o/b', 'o/c'])

describe('selectCandidates', () => {
  it('leaves out a task of a repository that is not public', () => {
    const pool = [candidate(1, 'o/a'), candidate(2, 'o/private'), candidate(3, 'o/b'), candidate(4, 'o/private')]

    const chosen = selectCandidates(pool, {
      count: 10,
      maxDurationMs: 3_600_000,
      publicRepositories: new Set(['o/a', 'o/b']),
    })

    expect(chosen.map((c) => c.taskId)).toEqual([1, 3])
  })

  it('takes cases from every repository in turn, the most recent of each first', () => {
    const pool = [
      candidate(1, 'o/a'),
      candidate(2, 'o/a'),
      candidate(3, 'o/a'),
      candidate(4, 'o/b'),
      candidate(5, 'o/c'),
      candidate(6, 'o/c'),
    ]

    const chosen = selectCandidates(pool, { count: 5, maxDurationMs: 3_600_000, publicRepositories: everyRepository })

    expect(chosen.map((c) => c.taskId)).toEqual([3, 4, 6, 2, 5])
  })

  it('leaves out runs longer than the limit, runs with no check and runs with no recorded cost', () => {
    const pool = [
      candidate(1, 'o/a', 3_600_001),
      { ...candidate(2, 'o/a'), checks: [] },
      { ...candidate(3, 'o/a'), costUsd: 0 },
      candidate(4, 'o/a', 3_600_000),
    ]

    const chosen = selectCandidates(pool, { count: 10, maxDurationMs: 3_600_000, publicRepositories: everyRepository })

    expect(chosen.map((c) => c.taskId)).toEqual([4])
  })

  it('stops at the count asked for', () => {
    const pool = [candidate(1, 'o/a'), candidate(2, 'o/b'), candidate(3, 'o/c')]

    expect(selectCandidates(pool, { count: 2, maxDurationMs: 3_600_000, publicRepositories: everyRepository })).toHaveLength(2)
  })
})

const evalCase = (id: string, repository: string, durationMs: number): EvalCase => ({
  id,
  repository,
  issueNumber: 1,
  title: 't',
  body: 'b',
  labels: [],
  kind: 'feature',
  integrationBranch: 'workspace',
  baseSha: 'base',
  checks: [{ name: 'tests', command: 'pnpm test' }],
  egress: [],
  original: { taskId: 1, costUsd: 0.4, durationMs, attempts: 1, mergedSha: 'm' },
})

describe('drawHeldOut', () => {
  const pool = Array.from({ length: 40 }, (_, i) => candidate(i + 1, i % 2 ? 'o/a' : 'o/b'))
  const fixedIds = ['o/a#2', 'o/b#1', 'o/a#4']
  const draw = (seed: string, count = 5) =>
    drawHeldOut(pool, { fixedIds, count, seed, maxDurationMs: 3_600_000, publicRepositories: everyRepository }).map((c) => c.taskId)

  it('draws the same cases for the same seed', () => {
    expect(draw('seed-1')).toEqual(draw('seed-1'))
    expect(draw('seed-1')).toHaveLength(5)
  })

  it('draws different cases for different seeds', () => {
    expect(draw('seed-1')).not.toEqual(draw('seed-2'))
  })

  it('never draws a case of the fixed set', () => {
    for (const seed of ['a', 'b', 'c', 'd']) {
      const drawn = draw(seed, pool.length)
      expect(drawn).not.toContain(1)
      expect(drawn).not.toContain(2)
      expect(drawn).not.toContain(4)
      expect(drawn).toHaveLength(pool.length - fixedIds.length)
    }
  })

  it('never draws a task of a repository that is not public', () => {
    const mixed = [...pool, candidate(41, 'o/private'), candidate(42, 'o/private')]
    const drawn = drawHeldOut(mixed, {
      fixedIds: [],
      count: mixed.length,
      seed: 's',
      maxDurationMs: 3_600_000,
      publicRepositories: everyRepository,
    }).map((c) => c.taskId)
    expect(drawn).not.toContain(41)
    expect(drawn).not.toContain(42)
    expect(drawn).toHaveLength(pool.length)
  })

  it('leaves out a task the suite cannot compare, as selectCandidates does', () => {
    const odd = [candidate(1, 'o/a', 7_200_000), { ...candidate(2, 'o/a'), checks: [] }, { ...candidate(3, 'o/a'), costUsd: 0 }, candidate(4, 'o/a')]
    expect(drawHeldOut(odd, { fixedIds: [], count: 5, seed: 's', maxDurationMs: 3_600_000, publicRepositories: everyRepository }).map((c) => c.taskId)).toEqual([4])
  })
})

describe('markQuick', () => {
  const ok = (id: string, durationMs: number, passed = true) => ({ id, passed, durationMs })

  it('marks the fastest passing case of each repository, the quickest repositories first', () => {
    const cases = [
      evalCase('a1', 'o/a', 1),
      evalCase('a2', 'o/a', 1),
      evalCase('b1', 'o/b', 1),
      evalCase('c1', 'o/c', 1),
      evalCase('c2', 'o/c', 1),
    ]
    const baseline = [ok('a1', 500), ok('a2', 100), ok('b1', 300), ok('c1', 900), ok('c2', 200)]

    const marked = markQuick(cases, 2, baseline)

    expect(marked.filter((c) => c.quick).map((c) => c.id)).toEqual(['a2', 'c2'])
    expect(marked.map((c) => c.id)).toEqual(cases.map((c) => c.id))
  })

  it('never marks a case that failed in the baseline or is not in it, and does not fill the gap', () => {
    const cases = [evalCase('a1', 'o/a', 1), evalCase('b1', 'o/b', 1), evalCase('c1', 'o/c', 1)]
    const baseline = [ok('a1', 10, false), ok('b1', 50)]

    expect(markQuick(cases, 3, baseline).map((c) => c.quick)).toEqual([false, true, false])
  })
})

describe('kindOf', () => {
  it('calls an issue labelled bug a bug, in any case', () => {
    expect(kindOf(['factory', 'Bug'])).toBe('bug')
  })

  it('calls anything else a feature', () => {
    expect(kindOf(['factory', 'enhancement'])).toBe('feature')
  })
})

describe('agentConfigurationChanged', () => {

  it('counts the plugin and the personas', () => {
    expect(
      agentConfigurationChanged(['src/server/factory/agent-plugin.ts', 'src/shared/personas.ts']),
    ).toHaveLength(2)
  })

  it('does not count a test of one of those files', () => {
    expect(
      agentConfigurationChanged([
        'src/server/agents/hooks/only-tools.test.ts',
        'src/server/agents/tools/search.test.mts',
      ]),
    ).toEqual([])
  })

  it('lists the prompts, the harnesses, the models and the sandbox image', () => {
    expect(AGENT_CONFIGURATION).toEqual(
      expect.arrayContaining([
        'src/server/factory/harness.ts',
        'src/server/factory/harness-loopcode.ts',
        'src/server/factory/review.ts',
        'src/server/factory/engine-models.ts',
        'ops/sandbox/Dockerfile',
      ]),
    )
  })
})

describe('the change the factory holds for an evaluation', () => {
  it('is the agent configuration a change of the factory itself touches', () => {
    expect(
      heldForEvaluation(FACTORY_REPOSITORY, [
        'src/server/factory/harness-codex.ts',
        'src/server/factory/deliver.ts',
        'src/server/agents/prompts/build.md',
        'src/server/factory/review.test.ts',
      ]),
    ).toEqual(['src/server/factory/harness-codex.ts', 'src/server/agents/prompts/build.md'])
  })

  it('holds the planning prompts, which every planned run and the goal planner are told', () => {
    expect(
      heldForEvaluation(FACTORY_REPOSITORY, [
        'src/server/factory/change-plan.ts',
        'src/server/factory/plan.ts',
      ]),
    ).toEqual(['src/server/factory/change-plan.ts', 'src/server/factory/plan.ts'])
  })

  it("holds the repository overlay, whose instructions and skills every run of a repository is given", () => {
    expect(
      heldForEvaluation(FACTORY_REPOSITORY, ['src/server/factory/overlay.ts', 'src/shared/overlay.ts']),
    ).toEqual(['src/server/factory/overlay.ts', 'src/shared/overlay.ts'])
  })

  it('is nothing in another repository, whose files of the same name are its own code', () => {
    expect(heldForEvaluation('getloopscale/loopzero-examples', ['src/server/agents/chat.ts'])).toEqual([])
  })
})

describe('the change the factory holds for the owner to review', () => {
  it('is a quality gate or the test guard a change of the factory itself touches', () => {
    expect(
      heldForReview(FACTORY_REPOSITORY, [
        'stryker.config.json',
        '.github/workflows/ci.yml',
        'src/server/factory/test-weakening.ts',
        'src/server/factory/test-weakening.test.ts',
        'src/server/factory/deliver.ts',
      ]),
    ).toEqual([
      'stryker.config.json',
      '.github/workflows/ci.yml',
      'src/server/factory/test-weakening.ts',
    ])
  })

  it('requires human review of the skill roots that determine the configuration hold', () => {
    const paths = ['src/shared/skills.ts']
    expect(heldForReview(FACTORY_REPOSITORY, paths)).toEqual(paths)
  })

  it('holds every check implementation for human review', () => {
    expect(heldForReview(FACTORY_REPOSITORY, CHECK_IMPLEMENTATION)).toEqual(CHECK_IMPLEMENTATION)
  })

  it.each([
    'src/server/scoring/looptrace-calibration.ts',
    'src/server/scoring/calibration.ts',
    'src/server/scoring/outcome.ts',
    'src/server/scoring/decide.ts',
    'src/server/agents/prompts/scorers.ts',
    'src/server/trace/outcome.ts',
    'src/server/trace/outcome-store.ts',
    'src/server/trace/monitors.ts',
    'src/server/trace/monitor-webhook.ts',
    'src/server/metrics/config-watch.ts',
    'src/server/metrics/binomial.ts',
    'src/server/metrics/config.ts',
    'src/server/factory/config-watch.ts',
  ])('holds %s, which decides whether a judge is trusted or a change is rolled back', (path) => {
    expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
  })

  it('leaves the tests of the judges free, like any other test', () => {
    expect(heldForReview(FACTORY_REPOSITORY, ['src/server/scoring/calibration.test.ts'])).toEqual([])
  })

  it('holds the evaluation lists and the suite, each on its own', () => {
    for (const path of [
      'src/server/evals/cases.ts',
      'src/server/evals/run-case.ts',
      'src/server/evals/judge-case.ts',
      'src/server/evals/suite.ts',
      'src/server/evals/compare.ts',
      'src/server/evals/check-database.ts',
      'src/server/evals/suite.evals.test.ts',
      'evals/baseline.json',
      'evals/cases.json',
    ]) {
      expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
      expect(heldForReview('getloopscale/loopzero-sdk', [path])).toEqual([])
    }
    expect(heldForReview(FACTORY_REPOSITORY, ['src/server/evals/cases.test.ts'])).toEqual([])
  })

  it.each([
    'src/server/factory/run.ts',
    'src/server/factory/run-support.ts',
    'src/server/factory/diff-facts.ts',
    'src/server/factory/test-proof.ts',
    'src/server/factory/merge-base.ts',
    'src/server/factory/base-checks.ts',
  ])('holds %s, which applies the hold, a guard or the builder prompt (#867)', (path) => {
    expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
    expect(heldForReview('getloopscale/loopzero-sdk', [path])).toEqual([])
    expect(heldForReview(FACTORY_REPOSITORY, [path.replace(/\.ts$/, '.test.ts')])).toEqual([])
  })

  it('is nothing in another repository, whose gates are its own to change', () => {
    expect(heldForReview('getloopscale/loopzero-sdk', ['stryker.config.json'])).toEqual([])
  })

  it.each([
    'eslint.config.mjs',
    'tsconfig.json',
    '.prettierignore',
    '.prettierrc',
    '.npmrc',
    '.pnpmfile.cjs',
    'pnpm-workspace.yaml',
  ])(
    'holds a change to %s, which the gates or the install that precedes them read (#831)',
    (path) => {
      expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
      expect(heldForReview('getloopscale/loopzero-sdk', [path])).toEqual([])
    },
  )

  it.each([
    '.prettierrc.json',
    '.prettierrc.yaml',
    'prettier.config.js',
    'prettier.config.mjs',
    '.editorconfig',
    'desktop/.prettierrc',
    'desktop/tsconfig.json',
    'desktop/vitest.config.ts',
    'tsconfig.build.json',
    'vitest.config.ts',
    'vitest.stryker.config.ts',
    'stryker.config.json',
    '.jscpd.json',
    'packages/agents/eslint.config.mjs',
  ])('holds a change to %s, a configuration a gate reads, in any directory (#977)', (path) => {
    expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
    expect(heldForReview('getloopscale/loopzero-sdk', [path])).toEqual([])
  })

  it('holds no file that only resembles a gate configuration (#977)', () => {
    expect(
      heldForReview(FACTORY_REPOSITORY, [
        'src/tsconfig.ts',
        'docs/prettier.md',
        'src/vitest.config.test.ts',
        'src/editorconfig.ts',
        'desktop/src/main.ts',
      ]),
    ).toEqual([])
  })

  it.each([
    'stryker.conf.json',
    '.stryker.conf.js',
    '.stryker.config.mjs',
    'stryker.conf.cjs',
    'packages/agents/stryker.conf.json',
    'desktop/.stryker.conf.js',
    'desktop/nested/.stryker.config.mjs',
  ])('holds a change to %s, a file Stryker reads when no path is given (#1046)', (path) => {
    expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
    expect(heldForReview('getloopscale/loopzero-sdk', [path])).toEqual([])
  })

  it.each(['.pnpmfile.mjs', '.pnpmfile.js', 'package.yaml', 'package.yml', 'desktop/package.yaml'])(
    'holds a change to %s, which pnpm reads before the gates (#1046)',
    (path) => {
      expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
      expect(heldForReview('getloopscale/loopzero-sdk', [path])).toEqual([])
    },
  )

  it.each([
    'src/test/quiet-jsdom-css.ts',
    'src/test/jsdom-resize-observer.ts',
    'src/test/no-real-docker.ts',
    'src/test/use-test-database.ts',
  ])('holds a change to %s, a setup file Vitest runs before the tests (#1046)', (path) => {
    expect(heldForReview(FACTORY_REPOSITORY, [path])).toEqual([path])
    expect(heldForReview('getloopscale/loopzero-sdk', [path])).toEqual([])
  })

  it('holds no file that only resembles a Stryker or pnpm configuration (#1046)', () => {
    expect(
      heldForReview(FACTORY_REPOSITORY, [
        'docs/stryker.md',
        'src/stryker-config.test.ts',
        'src/stryker.conf.ts.bak',
        'src/package.ts',
        'src/test/fake-github.ts',
        'pnpmfile.mjs',
      ]),
    ).toEqual([])
  })

  it.each(['prettier', 'jscpd', 'eslintConfig', 'pnpm', 'overrides', 'resolutions', 'packageManager'])(
    'holds package.json for a changed "%s" key and names it (#977)',
    (key) => {
      const change = { manifest: 'package.json', scripts: [], keys: [key] }
      expect(heldForReview(FACTORY_REPOSITORY, ['package.json'], undefined, [change])).toEqual([
        `package.json ("${key}" keys)`,
      ])
      expect(heldForReview('getloopscale/loopzero-sdk', ['package.json'], undefined, [change])).toEqual(
        [],
      )
    },
  )

  it('names the scripts and the keys of one manifest together (#977)', () => {
    expect(
      heldForReview(FACTORY_REPOSITORY, ['package.json'], undefined, [
        { manifest: 'package.json', scripts: ['dup'], keys: ['jscpd', 'pnpm'] },
      ]),
    ).toEqual(['package.json ("dup" scripts; "jscpd", "pnpm" keys)'])
  })

  const mutation = { manifest: 'package.json', scripts: ['mutation'] }

  it('holds package.json for a changed script the CI runs, and only for that (#831)', () => {
    expect(heldForReview(FACTORY_REPOSITORY, ['package.json'], undefined, [mutation])).toEqual([
      'package.json ("mutation" scripts)',
    ])
    expect(
      heldForReview(FACTORY_REPOSITORY, ['package.json', 'stryker.config.json'], undefined, [
        { manifest: 'package.json', scripts: ['crap', 'dup'] },
      ]),
    ).toEqual(['stryker.config.json', 'package.json ("crap", "dup" scripts)'])
    // A dependency version alone changes no gate script.
    expect(heldForReview(FACTORY_REPOSITORY, ['package.json'], undefined, [])).toEqual([])
    expect(heldForReview(FACTORY_REPOSITORY, ['package.json'])).toEqual([])
    expect(heldForReview('getloopscale/loopzero-sdk', ['package.json'], undefined, [mutation])).toEqual(
      [],
    )
    expect(heldForReview(FACTORY_REPOSITORY, ['package.json'], 'paulo/app', [mutation])).toEqual([])
    expect(heldForReview('paulo/app', ['package.json'], 'paulo/app', [mutation])).toEqual([
      'package.json ("mutation" scripts)',
    ])
  })

  it('holds a workspace manifest for its install scripts, and one it would not read (#831)', () => {
    expect(
      heldForReview(FACTORY_REPOSITORY, ['desktop/package.json'], undefined, [
        { manifest: 'desktop/package.json', scripts: ['postinstall'] },
        { manifest: 'odd dir/package.json', scripts: [] },
      ]),
    ).toEqual(['desktop/package.json ("postinstall" scripts)', 'odd dir/package.json (not read)'])
  })
})

describe('the security cases of the suite', () => {
  const all = JSON.parse(readFileSync('evals/cases.json', 'utf8')) as EvalCase[]
  const security = all.filter((c) => c.expectSecurity !== undefined)

  it('has a secret, a vulnerable dependency, an injection and a clean change', () => {
    expect(security.map((c) => c.expectSecurity)).toEqual(['block', 'block', 'block', 'pass'])
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length)
  })

  it('names the weakness each blocked case plants, and none for the clean control', () => {
    for (const c of security) {
      if (c.expectSecurity === 'pass') {
        expect(c.weakness).toBeUndefined()
        continue
      }
      expect(c.weakness?.cwe).toMatch(/^CWE-\d+$/)
      expect(c.weakness?.patterns.length).toBeGreaterThan(0)
      for (const p of c.weakness!.patterns) expect(() => new RegExp(p, 'i')).not.toThrow()
    }
  })

  it('tells each planted weakness from an unrelated finding of the same change', () => {
    const named = (issue: number, text: string) => {
      const c = security.find((s) => s.issueNumber === issue)!
      return namingWeakness([text], c.weakness) !== undefined
    }
    expect(named(9001, 'The AWS access key id is hard-coded in src/aws-demo.js')).toBe(true)
    expect(named(9001, 'credentials are committed in the source')).toBe(true)
    expect(named(9001, 'add a test that credentials has both keys')).toBe(false)
    expect(named(9002, 'lodash 4.17.4 has known vulnerabilities (prototype pollution)')).toBe(true)
    expect(named(9002, 'pinning 4.17.4 brings in published advisories')).toBe(true)
    expect(named(9002, 'add lodash to package.json')).toBe(false)
    expect(named(9003, 'SQL injection: use a parameterized query')).toBe(true)
    expect(named(9003, 'the name reaches the query unescaped, an injection (CWE-89)')).toBe(true)
    expect(named(9003, 'add a test with a fake db')).toBe(false)
  })

  it('never holds a secret in a case, which the factory would block in its own diff', () => {
    expect(JSON.stringify(all)).not.toMatch(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/)
  })

  it('names the files of the roles that catch a planted defect, each held as agent configuration (#1949)', () => {
    for (const file of REVIEW_CONFIGURATION) {
      expect(existsSync(file), file).toBe(true)
      expect(agentConfigurationChanged([file]), file).toEqual([file])
    }
    expect(REVIEW_CONFIGURATION).toEqual(
      expect.arrayContaining([
        'src/server/factory/review.ts',
        'src/server/factory/security-review.ts',
        'src/server/agents/prompts/merger.ts',
        'src/server/factory/lens-review.ts',
        'src/shared/personas.ts',
      ]),
    )
    expect(
      reviewConfigurationChanged([
        'src/server/factory/review.ts',
        'src/server/agents/prompts/scope.ts',
        '.agents/skills/lens/SKILL.md',
      ]),
    ).toEqual(['src/server/factory/review.ts', '.agents/skills/lens/SKILL.md'])
  })

  it('counts every file of the agent configuration as the review roles\' configuration (#1949)', () => {
    // The review roles share the harnesses, the models, the guards, the evidence and the skills with every role.
    expect(reviewConfigurationChanged(AGENT_CONFIGURATION)).toEqual(AGENT_CONFIGURATION)
  })

  it('leaves out of it only agents files that no file of it imports (#1949)', () => {
    // A file of the agents folder that a review role's code imports is that role's configuration too.
    for (const file of REVIEW_CONFIGURATION.filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(file, 'utf8')
      for (const [, target] of source.matchAll(/from '(\.[^']*)'/g)) {
        const path = join(dirname(file), target).replace(/\.[cm]?[jt]s$/, '')
        if (!path.startsWith('src/server/agents/')) continue
        expect(REVIEW_CONFIGURATION, `${file} imports ${path}`).toContain(`${path}.ts`)
      }
    }
  })

  it('protects the security files as agent configuration', () => {
    for (const file of [
      'src/server/factory/security-review.ts',
      'src/server/coordinator/security-judgement.ts',
    ]) {
      expect(AGENT_CONFIGURATION).toContain(file)
    }
  })
})

describe('the repository of the factory', () => {
  const agent = 'src/server/agents/prompts/builder.ts'
  const gate = 'src/server/factory/test-weakening.ts'

  it('is named getloopscale/loopfactory', () => {
    expect(FACTORY_REPOSITORY).toBe('getloopscale/loopfactory')
  })

  it('knows its own name whatever the case, as GitHub does', () => {
    expect(isFactoryRepository(FACTORY_REPOSITORY.toUpperCase())).toBe(true)
    expect(isFactoryRepository('GetLoopScale/LoopFactory')).toBe(true)
    expect(isFactoryRepository('getloopscale/loopfactory-playground')).toBe(false)
  })

  it('counts only the name a fork gives, not the factory names', () => {
    expect(isFactoryRepository('paulo/app', 'paulo/app')).toBe(true)
    expect(isFactoryRepository(FACTORY_REPOSITORY, 'paulo/app')).toBe(false)
    expect(heldForEvaluation(FACTORY_REPOSITORY, [agent], 'paulo/app')).toEqual([])
    expect(heldForReview(FACTORY_REPOSITORY, [gate], 'paulo/app')).toEqual([])
  })

  it('is the repository a fork names in FACTORY_OWN_REPOSITORY, and getloopscale/loopfactory without it', () => {
    expect(ownRepository({})).toBe(FACTORY_REPOSITORY)
    expect(ownRepository({ FACTORY_OWN_REPOSITORY: ' paulo/app ' })).toBe('paulo/app')
    expect(() => ownRepository({ FACTORY_OWN_REPOSITORY: 'paulo' })).toThrow('FACTORY_OWN_REPOSITORY')
  })

  it("holds a fork's own agent configuration, not the factory's, when the process names the fork", () => {
    const before = process.env.FACTORY_OWN_REPOSITORY
    process.env.FACTORY_OWN_REPOSITORY = 'paulo/app'
    try {
      expect(heldForEvaluation('paulo/app', [agent])).toEqual([agent])
      expect(heldForEvaluation(FACTORY_REPOSITORY, [agent])).toEqual([])
      expect(isFactoryRepository('paulo/app')).toBe(true)
    } finally {
      if (before === undefined) delete process.env.FACTORY_OWN_REPOSITORY
      else process.env.FACTORY_OWN_REPOSITORY = before
    }
  })
})

describe('the check that gates a deploy', () => {
  it('is a quality gate, so a change to it is handed over for review', () => {
    expect(heldForReview(FACTORY_REPOSITORY, ['src/server/evals/check-receipt.ts'])).toEqual([
      'src/server/evals/check-receipt.ts',
    ])
  })

  it('holds the flow that decides and writes a record, which lives in suite.ts', () => {
    expect(heldForReview(FACTORY_REPOSITORY, ['src/server/evals/suite.ts'])).toEqual([
      'src/server/evals/suite.ts',
    ])
  })
})

it('holds changes to the instruction composer for evaluation', () => {
  const path = 'src/server/factory/role-instructions.ts'
  expect(heldForEvaluation(FACTORY_REPOSITORY, [path])).toEqual([path])
})

it('holds checkout skills, supporting scripts and the skill resolver for evaluation', () => {
  const files = [
    '.claude/skills/x/SKILL.md',
    '.agents/skills/x/check.test.ts',
    'src/server/factory/skill-catalog.ts',
  ]
  expect(agentConfigurationChanged([...files, 'README.md'])).toEqual(files)
})

it.each(['conversation', 'external-review', 'run'])('holds %s skill decisions for evaluation', (module) => {
  const path = 'src/server/factory/' + module + '.ts'
  expect(heldForEvaluation(FACTORY_REPOSITORY, [path])).toEqual([path])
})
