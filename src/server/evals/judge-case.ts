import { shellEscapePosix } from 'loopzero-agents/sandbox'
import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { uploadChangesetCheck } from '../factory/changeset-check'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'
import type { CaseResult } from './compare'
import {
  checkout,
  command,
  isolated,
  silent,
  type Delivery,
  type Environment,
} from './evaluation-sandbox'

export function unmeasured(c: EvalCase, reason: string): CaseResult {
  return {
    id: c.id,
    passed: false,
    reason,
    cause: 'environment',
    durationMs: 0,
    costUsd: 0,
    attempts: 0,
    reviewRounds: 0,
    reachedVerdict: false,
  }
}

const dir = '/tmp/judge'
const git = 'git -C ' + dir + ' '
const controls =
  /(^|\/)(\.gitattributes|package-lock\.json|package\.json|\.npmrc|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\..*|(?:vitest|vite|jest|turbo|tsconfig)(?:\..*)?)$/

// Only the fresh judge gets the historical merge. Git consumes the bundle in
// isolation, after the credential used to fetch the two trusted trees is gone.
export async function judgeCase(
  env: Environment,
  c: EvalCase,
  delivery: Delivery,
  trial = false,
): Promise<CaseResult> {
  const original = c.original.mergedSha
  const checks = [...c.checks, ...(c.integrationChecks ?? [])]
  const reference = /^[a-f0-9]{40}$/.test(original) && !/^0+$/.test(original)
  if (!checks.length) return unmeasured(c, 'The case has no checks')
  if (!reference && !trial) return unmeasured(c, 'The case has no reference merge')
  return isolated(env, c.id, async (b, restrict) => {
    await command(b, checkout(c.repository, c.baseSha, dir))
    if (reference)
      await command(
        b,
        git + 'fetch --no-tags --depth=1 https://github.com/' + c.repository + '.git ' + original,
      )
    await restrict([{ domain: 'registry.npmjs.org' }, ...c.egress.map((domain) => ({ domain }))])
    const paths = async (range: string) =>
      (await command(b, git + 'diff --no-renames --name-only -z ' + range))
        .split('\0')
        .filter(Boolean)
    const tests = reference
      ? (await paths('--diff-filter=AM ' + c.baseSha + ' ' + original)).filter((p) =>
          TEST_FILE.test(p),
        )
      : []
    // A filtered workspace run can select no package containing a reference test.
    // Keep its diagnostic result in trial, without counting it as a pass.
    const specs = tests.filter((path) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(path))
    const covered =
      specs.length > 0 &&
      checks.some(
        ({ command }) =>
          command === 'npm test' ||
          command === 'pnpm test' ||
          specs.some((path) => /^[\w./-]+$/.test(path) && command === 'node --test ' + path),
      )
    const missing = !reference
      ? 'The case has no reference merge'
      : !specs.length
        ? 'The original merge has no withheld tests'
        : 'The check does not establish that it runs the withheld tests'
    if (!covered && !trial) return unmeasured(c, missing)
    await b.uploadFile('/tmp/delivered.bundle', delivery.bundle)
    await command(
      b,
      git +
        'fetch --no-tags /tmp/delivered.bundle HEAD && ' +
        git +
        'merge-base --is-ancestor ' +
        c.baseSha +
        ' FETCH_HEAD',
    )
    const changed = await paths(c.baseSha + ' FETCH_HEAD')
    if (!changed.length || changed.some((p) => controls.test(p)))
      return unmeasured(c, 'Empty delivery or changed test infrastructure')
    await command(
      b,
      git +
        'checkout -q --detach FETCH_HEAD && ' +
        git +
        'update-ref ' +
        shellEscapePosix('refs/remotes/origin/' + c.integrationBranch) +
        ' ' +
        c.baseSha,
    )
    // Candidate tests must not change discovery or replace the trusted suite.
    // Reset their paths before installing the historical test delta.
    const ownTests = changed.filter((p) => TEST_FILE.test(p))
    if (ownTests.length) {
      await b.uploadFile('/tmp/own-tests', ownTests.join('\0') + '\0')
      await command(
        b,
        git +
          `--literal-pathspecs restore --worktree --source=${c.baseSha} --pathspec-from-file=/tmp/own-tests --pathspec-file-nul`,
      )
    }
    if (tests.length) {
      await b.uploadFile('/tmp/withheld', tests.join('\0') + '\0')
      await command(
        b,
        git +
          '--literal-pathspecs restore --worktree --source=' +
          original +
          ' --pathspec-from-file=/tmp/withheld --pathspec-file-nul',
      )
    }
    await uploadChangesetCheck(b, checks)
    const measured = {
      id: c.id,
      durationMs: 0,
      costUsd: 0,
      attempts: 1,
      reviewRounds: 0,
      reachedVerdict: true,
    }
    for (const check of checks) {
      const result = await silent(b, 'cd ' + dir + ' && ' + check.command, DEFAULT_CHECK_MS)
      if (result.timedOut || result.exitCode === 124)
        return unmeasured(c, check.name + ' reached its time limit')
      if (result.exitCode !== 0)
        return { ...measured, passed: false, reason: check.name + ' failed the delivered branch' }
    }
    if (!covered) return unmeasured(c, missing + '. Trial checks passed without independent proof')
    return { ...measured, passed: true, reason: 'Passed checks with the original tests' }
  })
}
