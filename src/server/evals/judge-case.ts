import { shellEscapePosix } from 'loopzero-agents/sandbox'
import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { uploadChangesetCheck } from '../factory/changeset-check'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'
import type { CaseResult } from './compare'
import {
  EvaluationTimeout,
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

// Only trusted case metadata and the original test delta can establish this status.
// A missing delivery, failed checkout or timeout must never shrink the required set.
export function trialOnlyReason(c: EvalCase) {
  const checks = [...c.checks, ...(c.integrationChecks ?? [])]
  if (!checks.length) return 'The case has no checks'
  // As in test-proof, installation prepares the checkout but cannot verify it alone.
  if (!checks.some((check) => check.name !== 'install' && check.command.trim()))
    return 'The case has no runnable check beyond installation'
  if (/^0{40}$/.test(c.original.mergedSha)) return 'The case has no reference merge'
}

const dir = '/tmp/judge'
const git = 'git -C ' + dir + ' '

export async function judgeCase(
  env: Environment,
  c: EvalCase,
  delivery: Delivery,
  trial = false,
  checkMs = DEFAULT_CHECK_MS,
): Promise<CaseResult & { trialOnly?: true }> {
  const original = c.original.mergedSha
  const checks = [...c.checks, ...(c.integrationChecks ?? [])]
  const reference = !/^0{40}$/.test(original)
  const observation = trialOnlyReason(c)
  if (observation && (!trial || !checks.length))
    return { ...unmeasured(c, observation), trialOnly: true }
  if (!/^[a-f0-9]{40}$/.test(original)) return unmeasured(c, 'Invalid reference merge')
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
    const missing =
      observation ?? (!tests.length ? 'The original merge has no withheld tests' : undefined)
    if (missing && !trial) return { ...unmeasured(c, missing), trialOnly: true as const }
    await b.uploadFile('/tmp/delivered.bundle', delivery.bundle)
    try {
      await command(
        b,
        git +
          'fetch --no-tags /tmp/delivered.bundle HEAD && ' +
          git +
          'merge-base --is-ancestor ' +
          c.baseSha +
          ' FETCH_HEAD',
      )
    } catch (error) {
      if (error instanceof EvaluationTimeout) throw error
      return unmeasured(c, 'Invalid delivery bundle or case base')
    }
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
    const measured = {
      id: c.id,
      durationMs: 0,
      costUsd: 0,
      attempts: 1,
      reviewRounds: 0,
      reachedVerdict: true,
    }
    for (const check of checks) {
      // An earlier command (including an install hook) can rewrite the checkout.
      // Give each recorded command the original tests again.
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
      await uploadChangesetCheck(b, [check])
      const result = await silent(b, 'cd ' + dir + ' && ' + check.command, checkMs)
      if (result.timedOut || result.exitCode === 124)
        return unmeasured(c, 'too_slow: ' + check.name + ' reached its time limit')
      if (missing && result.exitCode !== 0)
        return {
          ...unmeasured(c, missing + '. Trial check failed: ' + check.name),
          trialOnly: true as const,
        }
      if (result.exitCode !== 0)
        return { ...measured, passed: false, reason: check.name + ' failed the delivered branch' }
    }
    if (missing)
      return {
        ...unmeasured(c, missing + '. Trial checks passed'),
        trialOnly: true as const,
      }
    return { ...measured, passed: true, reason: 'Passed checks with the original tests' }
  })
}
