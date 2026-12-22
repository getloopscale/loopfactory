import { describe, expect, it } from 'vitest'

import {
  checkEvidence,
  findingSignature,
  recurrenceComment,
  recurrenceIsNewIssue,
  issueBody,
  issueTitle,
  togetherBody,
  togetherTitle,
  failedStep,
  logEvidence,
  newIssuesCapFromEnv,
  promotionPullRequests,
  withEvidence,
  type FailedCheck,
  type FailureAt,
  type SeenCheck,
} from './promotion'

describe('newIssuesCapFromEnv', () => {
  it('is three when nothing is set', () => {
    expect(newIssuesCapFromEnv({})).toBe(3)
  })

  it('takes a whole number, zero included', () => {
    expect(newIssuesCapFromEnv({ FACTORY_PROMOTION_ISSUES_PER_PASS: '10' })).toBe(10)
    expect(newIssuesCapFromEnv({ FACTORY_PROMOTION_ISSUES_PER_PASS: '0' })).toBe(0)
  })

  it('refuses anything else, naming the variable', () => {
    for (const value of ['-1', '2.5', 'many']) {
      expect(() => newIssuesCapFromEnv({ FACTORY_PROMOTION_ISSUES_PER_PASS: value })).toThrow(
        `FACTORY_PROMOTION_ISSUES_PER_PASS must be a whole number of issues, got ${value}`,
      )
    }
  })
})

const stamp = (line: string) => `2026-11-11T17:30:19.5575638Z ${line}`

describe('promotionPullRequests', () => {
  it('watches workspace into develop, develop into the release branch, and the version pull request', () => {
    expect(promotionPullRequests('workspace', 'main')).toEqual([
      { head: 'workspace', base: 'develop' },
      { head: 'develop', base: 'main' },
      { head: 'changeset-release/main', base: 'main' },
    ])
  })

  it('watches the integration branch the repository chose into develop', () => {
    expect(promotionPullRequests('trunk', 'main')[0]).toEqual({ head: 'trunk', base: 'develop' })
  })
})

describe('logEvidence', () => {
  it('keeps the error lines of a job log, without the timestamp or the colors', () => {
    const log = [
      stamp('##[group]Run pnpm test'),
      stamp('\u001b[31m FAIL \u001b[39m tests/memory.live.test.ts > recalls the fact'),
      stamp("AssertionError: expected 'I do not know' to contain 'jteygfst'"),
      stamp('all good here'),
      stamp('##[error]Process completed with exit code 1.'),
    ].join('\n')
    expect(logEvidence(log)).toEqual([
      'FAIL  tests/memory.live.test.ts > recalls the fact',
      "AssertionError: expected 'I do not know' to contain 'jteygfst'",
    ])
  })

  it('keeps an eslint error with the file it is in', () => {
    const log = [
      stamp('/home/runner/work/loopzero/loopzero/apps/loopbot/tests/http-api.test.ts'),
      stamp('##[error]  259:114  error  Unexpected any  @typescript-eslint/no-explicit-any'),
      stamp('/home/runner/work/loopzero/loopzero/apps/loopbot/tests/clean.test.ts'),
      stamp('✖ 1 problem (1 error, 0 warnings)'),
    ].join('\n')
    expect(logEvidence(log)).toEqual([
      'apps/loopbot/tests/http-api.test.ts',
      '259:114  error  Unexpected any  @typescript-eslint/no-explicit-any',
      '✖ 1 problem (1 error, 0 warnings)',
    ])
  })

  it('keeps a TypeScript error and drops the lines every failed job ends with', () => {
    const log = [
      stamp('src/a.ts(3,1): error TS2304: Cannot find name x.'),
      stamp('ELIFECYCLE  Command failed with exit code 1.'),
      stamp('ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  loopclaw@0.1.0 test'),
      stamp('##[error]at least one dependency did not succeed: see the table above.'),
    ].join('\n')
    expect(logEvidence(log)).toEqual(['src/a.ts(3,1): error TS2304: Cannot find name x.'])
  })

  it('says each line once, and stops at forty', () => {
    const repeated = Array.from({ length: 3 }, () => stamp('AssertionError: same')).join('\n')
    expect(logEvidence(repeated)).toEqual(['AssertionError: same'])
    const many = Array.from({ length: 60 }, (_, i) => stamp(`AssertionError: case ${i}`)).join('\n')
    expect(logEvidence(many)).toHaveLength(40)
  })

  it('keeps the failure the runner reports even after forty lines of errors that tests logged and passed', () => {
    // A suite that passes prints the errors its tests provoke on purpose; the failure is reported at the end.
    const noise = Array.from({ length: 60 }, (_, i) =>
      stamp(`TypeError: run.events(...) is not a function (logged by passing test ${i})`),
    )
    const log = [
      ...noise,
      stamp(
        ' FAIL   @getloopscale/loopzero-agents  tests/unit/capability-map-is-current.test.ts > has NOT drifted',
      ),
      stamp('##[error]AssertionError: docs/capability-map.md has drifted from the package'),
      stamp('##[error]Process completed with exit code 1.'),
    ].join('\n')

    const evidence = logEvidence(log)

    expect(evidence).toHaveLength(40)
    expect(evidence.slice(-2)).toEqual([
      'FAIL   @getloopscale/loopzero-agents  tests/unit/capability-map-is-current.test.ts > has NOT drifted',
      'AssertionError: docs/capability-map.md has drifted from the package',
    ])
  })

  it('keeps a failure the log printed plainly before the runner annotated it', () => {
    const noise = Array.from({ length: 60 }, (_, i) =>
      stamp(`TypeError: logged by passing test ${i}`),
    )
    const log = [
      ...noise,
      stamp('AssertionError: the map has drifted'),
      stamp('##[error]AssertionError: the map has drifted'),
    ].join('\n')

    const evidence = logEvidence(log)

    expect(evidence).toHaveLength(40)
    expect(evidence.at(-1)).toBe('AssertionError: the map has drifted')
  })

  it('keeps forty lines when more than forty report the failure', () => {
    const log = Array.from({ length: 50 }, (_, i) => stamp(` FAIL  tests/case-${i}.test.ts`)).join(
      '\n',
    )

    const evidence = logEvidence(log)

    expect(evidence).toHaveLength(40)
    expect(evidence[39]).toBe('FAIL  tests/case-39.test.ts')
  })

  it('drops the warnings a package manager prints while installing', () => {
    const log = [
      stamp(
        ' WARN  Failed to create bin at /home/runner/work/loopzero/loopzero/apps/loopbot/node_modules/.bin/loopzero. ENOENT: no such file or directory',
      ),
      stamp('error TS2322: Type string is not assignable to type number.'),
    ].join('\n')

    expect(logEvidence(log)).toEqual([
      'error TS2322: Type string is not assignable to type number.',
    ])
  })

  it('cuts a very long line', () => {
    const line = `AssertionError: ${'x'.repeat(500)}`
    expect(logEvidence(stamp(line))[0]).toHaveLength(300)
  })

  it('strips a timestamp without fractions or a space after it, and keeps one in the middle', () => {
    expect(logEvidence('2026-11-11T17:30:19Z FAIL a')).toEqual(['FAIL a'])
    expect(logEvidence('2026-11-11T17:30:19.5ZFAIL b')).toEqual(['FAIL b'])
    expect(logEvidence('FAIL at 2026-11-11T17:30:19.5Z c')).toEqual([
      'FAIL at 2026-11-11T17:30:19.5Z c',
    ])
  })

  it('keeps a line a script starts with a ballot cross, as a changelog check prints its failure', () => {
    const log = [
      stamp(
        '✗ [changelog] @getloopscale/loopzero-agents@16.11.0 shipped on 2026-11-19 and no dated section names it.',
      ),
      stamp('##[error]Process completed with exit code 1.'),
    ].join('\n')

    expect(logEvidence(log)).toEqual([
      '✗ [changelog] @getloopscale/loopzero-agents@16.11.0 shipped on 2026-11-19 and no dated section names it.',
    ])
  })

  it('keeps a cross only when the line starts with it', () => {
    expect(logEvidence(stamp('✖ 3 problems'))).toEqual(['✖ 3 problems'])
    expect(logEvidence(stamp('built ✖ nothing'))).toEqual([])
  })

  it('reads a lint error with wide line and column numbers and any spacing', () => {
    const log = [stamp('/home/runner/work/r/r/src/a.ts'), stamp('120:45   error   no-x  rule')]
    expect(logEvidence(log.join('\n'))).toEqual(['src/a.ts', '120:45   error   no-x  rule'])
  })

  it('does not take a lint position in the middle of a line for a lint error', () => {
    expect(logEvidence(stamp('see 12:30 error codes'))).toEqual([])
    const log = [stamp('/x/src/a.ts'), stamp('FAIL near 12:30 error y')]
    expect(logEvidence(log.join('\n'))).toEqual(['FAIL near 12:30 error y'])
  })

  it('takes as a file only a line that is a path and nothing else', () => {
    const lint = stamp('1:2  error  rule')
    expect(logEvidence([stamp('at /x/a.ts'), lint].join('\n'))).toEqual(['1:2  error  rule'])
    expect(logEvidence([stamp('/x/a.ts extra'), lint].join('\n'))).toEqual(['1:2  error  rule'])
  })

  it('removes the runner checkout only at the start of a path', () => {
    const log = [stamp('/tmp/home/runner/work/r/r/a.ts'), stamp('1:2  error  rule')]
    expect(logEvidence(log.join('\n'))[0]).toBe('/tmp/home/runner/work/r/r/a.ts')
  })

  it('takes as a list heading only a whole line ending in its count', () => {
    expect(logEvidence(['Unused files (12)', 'a.ts', ''].join('\n'))).toEqual([
      'Unused files (12)',
      'a.ts',
    ])
    expect(logEvidence(['Unused files (1) found', 'a.ts', ''].join('\n'))).toEqual([])
    expect(logEvidence(['the Unused files (1)', 'a.ts', ''].join('\n'))).toEqual([])
  })
})

describe('checkEvidence', () => {
  it('gives the annotations, then the first lines of the summary', () => {
    expect(
      checkEvidence(['a.ts:1 Unused import'], '\n Quality Gate failed \n\n2 conditions\n'),
    ).toEqual(['a.ts:1 Unused import', 'Quality Gate failed', '2 conditions'])
  })

  it('takes ten summary lines, says each line once and stops at forty', () => {
    const summary = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
    expect(checkEvidence([], summary)).toHaveLength(10)
    expect(checkEvidence(['same', 'same'], '')).toEqual(['same'])
    const many = Array.from({ length: 60 }, (_, i) => `a.ts:${i} x`)
    expect(checkEvidence(many, '')).toHaveLength(40)
    expect(checkEvidence([`a.ts:1 ${'y'.repeat(400)}`], '')[0]).toHaveLength(300)
  })
})

describe('recurrenceComment', () => {
  it('names the new commit, the promotion and the check', () => {
    const comment = recurrenceComment(
      { name: 'CI', url: 'https://github.com/o/r/runs/3', evidence: [] },
      {
        pullRequest: { number: 12, url: 'u' },
        head: 'develop',
        base: 'main',
        sha: 'beef1234567',
        rerun: 'failed-again',
      },
    )
    expect(comment).toBe(
      'The same failure is back on `beef123`, the head of develop -> main (#12): https://github.com/o/r/runs/3',
    )
  })
})

describe('findingSignature', () => {
  it('is the same for the same failure on another commit, with other random values', () => {
    const a = findingSignature('Live model', [
      "AssertionError: expected 'x' to contain 'tok-e995236d5eeb'",
    ])
    const b = findingSignature('Live model', [
      "AssertionError: expected 'x' to contain 'tok-fb4d823c8edc'",
    ])
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{16}$/)
  })

  it('ignores what a quoted string says, in single or double quotes', () => {
    expect(findingSignature('CI', ["expected 'foo'"])).toBe(
      findingSignature('CI', ["expected 'bar'"]),
    )
    expect(findingSignature('CI', ['expected "foo"'])).toBe(
      findingSignature('CI', ['expected "bar"']),
    )
  })

  it('ignores how many digits a number has', () => {
    expect(findingSignature('CI', ['took 5 ms'])).toBe(findingSignature('CI', ['took 12 ms']))
  })

  it('keeps short words and words that are not hexadecimal', () => {
    expect(findingSignature('CI', ['miss in bad'])).not.toBe(
      findingSignature('CI', ['miss in fed']),
    )
    expect(findingSignature('CI', ['ZZZZZZ'])).not.toBe(findingSignature('CI', ['YYYYYY']))
  })

  it('ignores the order the lines came in', () => {
    expect(findingSignature('CI', ['a', 'b'])).toBe(findingSignature('CI', ['b', 'a']))
  })
})

describe('withEvidence', () => {
  const failed = (name: string, evidence: string[]): FailedCheck => ({
    name,
    url: `https://github.com/o/r/runs/${name}`,
    evidence,
  })

  it('drops a check that only says another one failed, when that one says why', () => {
    const checks = [failed('CI', []), failed('validate', ['Unused devDependencies (1)'])]
    expect(withEvidence(checks).map((c) => c.name)).toEqual(['validate'])
  })

  it('keeps a check without evidence when it is the only failure', () => {
    expect(withEvidence([failed('CI', [])]).map((c) => c.name)).toEqual(['CI'])
  })
})

describe('the issue', () => {
  const check: FailedCheck = {
    name: 'validate (node 22.12)',
    url: 'https://github.com/o/r/actions/runs/1/job/2',
    evidence: ['Unused devDependencies (1)', 'onnxruntime-node  packages/sdk/package.json:455:6'],
  }
  const at = {
    pullRequest: { number: 979, url: 'https://github.com/o/r/pull/979' },
    head: 'workspace',
    base: 'develop',
    sha: 'acf5736aaaa',
    rerun: 'failed-again',
  } satisfies FailureAt

  it('names the check and the promotion in its title', () => {
    expect(issueTitle(check, at)).toBe(
      'promotion: `validate (node 22.12)` fails on workspace -> develop',
    )
  })

  it('carries the run, the commit and the lines the log showed', () => {
    const body = issueBody(check, at)
    expect(body).toContain('https://github.com/o/r/actions/runs/1/job/2')
    expect(body).toContain('#979')
    expect(body).toContain('`acf5736`')
    expect(body).toContain('onnxruntime-node  packages/sdk/package.json:455:6')
    expect(body).toContain('after a rerun')
    expect(body).not.toContain('a person decides')
  })

  it('goes from the description straight to the evidence when the factory can fix it', () => {
    const lines = issueBody(check, at).split('\n')
    const description = lines.findIndex((line) => line.startsWith('The check '))
    expect(lines.slice(description + 1, description + 3)).toEqual(['', '## Evidence'])
  })

  it('says a job whose installation lacks actions: write was not rerun', () => {
    const body = issueBody(check, { ...at, rerun: 'skipped' })
    expect(body).toContain('has not granted `actions: write`, so it was not rerun')
    expect(body).not.toContain('after a rerun')
  })

  it('says a job GitHub would not rerun could not be rerun, and failed on its first attempt', () => {
    const body = issueBody(check, { ...at, rerun: 'refused' })
    expect(body).toContain(
      'GitHub refused to rerun it, so it could not be rerun: the evidence is from its first attempt.',
    )
    expect(body).not.toContain('after a rerun')
    expect(body).not.toContain('not a GitHub Actions job')
  })

  it('tells a person why the factory leaves a secret scanner to them', () => {
    expect(issueBody({ ...check, name: 'trufflehog / TruffleHog' }, at)).toContain(
      'a person decides',
    )
  })

  it('links the issue the same failure was filed in before', () => {
    const body = issueBody(check, at, { number: 51, url: 'https://github.com/o/r/issues/51' })
    expect(body).toContain(
      'The same failure was filed before as #51 (https://github.com/o/r/issues/51), and it is back after that fix.',
    )
  })

  it('says when the log had no line to show', () => {
    expect(issueBody({ ...check, evidence: [] }, at)).toContain('No error line')
  })
})

describe('the issue for several checks of one head', () => {
  const where = {
    pullRequest: { number: 979, url: 'https://github.com/o/r/pull/979' },
    head: 'workspace',
    base: 'develop',
    sha: 'acf5736aaaa',
  }
  const seen = (name: string, rerun: SeenCheck['rerun'], evidence: string[]): SeenCheck => ({
    name,
    url: `https://github.com/o/r/runs/${name}`,
    evidence,
    rerun,
  })
  const checks = [
    seen('Type tests', 'failed-again', ['error TS2345: Argument of type']),
    seen('surface parity', 'not-actions', ['missing export applyOutputStyle']),
    seen('Release record', 'refused', ['no dated section names it']),
  ]

  it('names every check and the promotion in its title', () => {
    expect(togetherTitle(checks, where)).toBe(
      'promotion: 3 checks fail on workspace -> develop: `Type tests`, `surface parity`, `Release record`',
    )
  })

  it('names the first three checks and counts the rest when there are more', () => {
    const five = [...checks, seen('lint', 'failed-again', []), seen('unit', 'failed-again', [])]
    expect(togetherTitle(five, where)).toBe(
      'promotion: 5 checks fail on workspace -> develop: `Type tests`, `surface parity`, `Release record` and 2 more',
    )
  })

  it('carries each check with its run, its rerun and the lines its log showed', () => {
    const body = togetherBody(checks, where)
    expect(body).toContain('### `Type tests`')
    expect(body).toContain('https://github.com/o/r/runs/surface parity')
    expect(body).toContain('error TS2345: Argument of type')
    expect(body).toContain('missing export applyOutputStyle')
    expect(body).toContain('no dated section names it')
    expect(body).toContain('It failed, and again after a rerun.')
    expect(body).toContain('It failed. It is not a GitHub Actions job, so it was not rerun.')
    expect(body).toContain('#979')
    expect(body).toContain('`acf5736`')
  })

  it('is done only when every check passes, with nothing skipped', () => {
    const body = togetherBody(checks, where)
    expect(body).toContain(
      '- `Type tests`, `surface parity` and `Release record` pass on the promotion pull request.',
    )
    expect(body).toContain('no test is skipped and no rule is turned off')
  })

  it('keeps a fence in one log from breaking the evidence blocks', () => {
    const body = togetherBody([seen('a', 'failed-again', ['~~~~ injected']), checks[0]], where)
    expect(body.match(/^~~~~/gm)).toHaveLength(4)
  })
})

describe('recurrenceIsNewIssue', () => {
  it('comments on an open issue whose fix is not integrated yet', () => {
    expect(recurrenceIsNewIssue({ issueOpen: true, fixIntegrated: false })).toBe(false)
  })

  it("opens a new issue when the open issue's fix was already integrated", () => {
    expect(recurrenceIsNewIssue({ issueOpen: true, fixIntegrated: true })).toBe(true)
  })
})

describe('failedStep after a shell step', () => {
  it('gives a failed action step no command of the shell step before it', () => {
    const log = [
      '##[group]Run pnpm build',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      '##[group]Run some-org/deploy-action@v2',
      'with:',
      '  token: ***',
      '##[endgroup]',
      '##[error]Process completed with exit code 1.',
    ].join('\n')

    expect(failedStep(log)).toBeUndefined()
  })
})

describe('failedStep', () => {
  it('carries the whole script of a multiline run step, up to its shell line', () => {
    const log = [
      '##[group]Run set -e',
      'pnpm build',
      'node scripts/check.mjs',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      '##[error]Process completed with exit code 1.',
    ].join('\n')
    expect(failedStep(log)?.command).toBe('set -e\npnpm build\nnode scripts/check.mjs')
  })

  it('shows no command when a step of another kind began after the shell step', () => {
    const log = '##[group]Run pnpm build\nok\n##[group]Post job cleanup\n##[error]boom'
    expect(failedStep(log)).toBeUndefined()
  })

  it('names the script that exited and the command of the step', () => {
    const log = [
      '2026-11-12T10:00:00Z ##[group]Run pnpm quality',
      '2026-11-12T10:00:00Z shell: bash',
      'ERROR: "quality:loc" exited with 1.',
      '2026-11-12T10:00:01Z ##[error]Process completed with exit code 1.',
    ].join('\n')
    expect(failedStep(log)).toEqual({ name: 'quality:loc', command: 'pnpm quality' })
    expect(logEvidence(log)).toEqual(['ERROR: "quality:loc" exited with 1.'])
  })

  it('falls back to the command, and to nothing for a log without steps', () => {
    expect(failedStep('##[group]Run npm test\n##[error]boom\n##[group]Run post')).toEqual({
      name: 'npm test',
      command: 'npm test',
    })
    expect(failedStep('nothing here')).toBeUndefined()
  })

  it('keeps depcruise rule lines and errno lines as evidence', () => {
    expect(logEvidence('error types-dont-import-runtime: a.ts → b.ts')).toHaveLength(1)
    expect(logEvidence('Error: ENOTEMPTY: directory not empty, rmdir x')).toHaveLength(1)
    expect(logEvidence('ENOTEMPTY: directory not empty')).toHaveLength(1)
  })

  it('keeps the consumed changeset files and the back-merge instruction', () => {
    const log = [
      '2026-11-12T10:00:00Z ##[group]Run node scripts/check-changesets.mjs',
      '2026-11-12T10:00:01Z Consumed changeset files that came back:',
      '2026-11-12T10:00:01Z   .changeset/brave-lions.md',
      '2026-11-12T10:00:01Z   .changeset/odd-pears.md',
      '2026-11-12T10:00:01Z',
      '2026-11-12T10:00:01Z back-merge origin/workspace into this branch first.',
      '2026-11-12T10:00:02Z ##[error]Process completed with exit code 1.',
    ].join('\n')
    expect(logEvidence(log)).toEqual([
      'Consumed changeset files that came back:',
      '.changeset/brave-lions.md',
      '.changeset/odd-pears.md',
      'back-merge origin/workspace into this branch first.',
    ])
  })
})
