import { describe, expect, it } from 'vitest'

import { readOf } from '../factory/doctor'
import { conflictNote } from '../panel/actions'

import {
  decide,
  MAX_APPLIED,
  rerunDone,
  seen,
  UNKNOWN_LIMIT_MS,
  type RecordedAction,
} from './decide'
import { recognise, type TaskException } from './exceptions'

const exception = (over: Partial<TaskException> = {}): TaskException => ({
  kind: 'checks_unchanged',
  taskId: 7,
  head: 'abc1234def',
  evidence: 'CI:\n~~~~text\nERROR: lint exited with 1\n~~~~',
  ...over,
})

const recorded = (over: Partial<RecordedAction> = {}): RecordedAction => ({
  exceptionKind: 'stalled',
  headSha: 'old0000',
  action: 'retry_from_finding',
  outcome: 'applied',
  ...over,
})

describe('whether an exception was already decided', () => {
  const onHead = (outcome: RecordedAction['outcome']) =>
    recorded({ exceptionKind: 'checks_unchanged', headSha: 'abc1234def', outcome })

  it('is decided when a row names its kind on the same head', () => {
    expect(seen(exception(), [onHead('applied')], 'auto')).toBe(true)
    expect(seen(exception(), [onHead('escalated')], 'auto')).toBe(true)
    expect(seen(exception(), [onHead('refused')], 'trial')).toBe(true)
  })

  it('is not decided on another head, or for another kind', () => {
    const otherHead = recorded({ exceptionKind: 'checks_unchanged' })
    const otherKind = recorded({ headSha: 'abc1234def' })
    for (const mode of ['trial', 'auto'] as const) {
      expect(seen(exception(), [otherHead], mode)).toBe(false)
      expect(seen(exception(), [otherKind], mode)).toBe(false)
      expect(seen(exception(), [], mode)).toBe(false)
    }
  })

  it('leaves the head free for auto when only a trial decided it', () => {
    expect(seen(exception(), [onHead('trial')], 'auto')).toBe(false)
  })

  it('counts a trial row as decided while the coordinator is still in trial', () => {
    expect(seen(exception(), [onHead('trial')], 'trial')).toBe(true)
  })
})

describe('deciding one action for an exception', () => {
  it('sends work back on its branch with the output of the checks that failed', () => {
    const decided = decide(exception(), [])
    expect(decided).toEqual({
      action: 'send_back',
      reason:
        'the required checks failed on abc1234 and the last run changed nothing: sent back on its branch with what the checks reported',
      note: "The coordinator sent this back: the repository's required checks failed on abc1234 and the last run changed nothing. Fix what they report.\n\nCI:\n~~~~text\nERROR: lint exited with 1\n~~~~",
    })
  })

  it('merges the base into work whose pull request conflicts with it, with no agent, before anything else', () => {
    for (const evidence of ['CI:\nnothing failed', '']) {
      expect(decide(exception({ evidence, conflictsWith: 'workspace' }), [])).toEqual({
        action: 'merge_base',
        reason:
          'the required checks failed on abc1234 and the last run changed nothing, and its pull request conflicts with workspace: the factory merges workspace into its branch with no agent, and the checks and the review read the merge',
        note: 'The coordinator merges workspace into this branch: its pull request conflicts with workspace, and the last run changed nothing after the required checks failed on abc1234. No agent runs; the checks and the review read the merge.',
      })
    }
  })

  it('merges the base again for the merge agent, never sending the builder to merge it, once a merge of it was applied', () => {
    const merged = recorded({ exceptionKind: 'checks_unchanged', action: 'merge_base' })
    for (const evidence of ['CI:\nnothing failed', '']) {
      expect(decide(exception({ evidence, conflictsWith: 'workspace' }), [merged])).toEqual({
        action: 'merge_base',
        reason:
          'the required checks failed on abc1234 and the last run changed nothing, and its pull request still conflicts with workspace after the factory merged it before: the factory merges workspace into its branch again, the merge agent resolves what conflicts, and the checks and the review read the merge',
        note: 'The coordinator merges workspace into this branch again: its pull request still conflicts with workspace, and the last run changed nothing after the required checks failed on abc1234. The factory merges it, the merge agent resolves what conflicts and the factory commits the resolution; the checks and the review read the merge.',
      })
    }
  })

  it('never decides a send-back with the conflict note for a conflicting pull request', () => {
    const merged = recorded({ exceptionKind: 'checks_unchanged', action: 'merge_base' })
    for (const kind of ['checks_unchanged', 'pull_conflict'] as const) {
      for (const tried of [[], [merged]]) {
        const decided = decide(exception({ kind, conflictsWith: 'workspace' }), tried)
        expect(decided.action).toBe('merge_base')
        expect(decided.note).not.toBe(conflictNote('workspace'))
      }
    }
  })

  it('escalates a conflict once two checks actions were applied, queueing no third merge', () => {
    const merges = [
      recorded({ exceptionKind: 'checks_unchanged', action: 'merge_base', headSha: 'a1' }),
      recorded({ exceptionKind: 'checks_unchanged', action: 'merge_base', headSha: 'a2' }),
    ]
    expect(merges).toHaveLength(MAX_APPLIED)
    expect(decide(exception({ conflictsWith: 'workspace' }), merges)).toMatchObject({
      action: 'escalate',
      limit: 'family',
    })
  })

  it('merges the base again when the earlier merge of it was not applied', () => {
    for (const outcome of ['trial', 'refused', 'failed', 'escalated'] as const) {
      const tried = recorded({ exceptionKind: 'checks_unchanged', action: 'merge_base', outcome })
      const decided = decide(exception({ conflictsWith: 'workspace' }), [tried])
      expect(decided.action).toBe('merge_base')
    }
    const other = recorded({ exceptionKind: 'checks_unchanged', action: 'send_back' })
    expect(decide(exception({ conflictsWith: 'workspace' }), [other]).action).toBe('merge_base')
  })

  it('sends work back with what the failed GitHub Actions jobs logged when nothing else quoted the checks', () => {
    const logged = 'build (https://ci/1):\n~~~~text\nFAIL a.test.ts\n~~~~'
    expect(decide(exception({ evidence: '', ciOutput: logged }), [])).toEqual({
      action: 'send_back',
      reason:
        'the required checks failed on abc1234 and the last run changed nothing: sent back on its branch with what the failed GitHub Actions jobs logged',
      note: `The coordinator sent this back: the repository's required checks failed on abc1234 and the last run changed nothing. Fix what they report.\n\n${logged}`,
    })
  })

  it('prefers what the handoff or the factory kept to what GitHub Actions logged', () => {
    const kept = exception({ ciOutput: 'logged' })
    expect(decide(kept, []).note).not.toContain('logged')
    const factory = exception({ evidence: '', checkOutput: 'printed', ciOutput: 'logged' })
    expect(decide(factory, []).note).toContain('printed')
    expect(decide(factory, []).note).not.toContain('logged')
    expect(decide(factory, []).reason).toContain('with what the checks reported')
  })

  it('escalates failed checks when GitHub Actions logged nothing either', () => {
    expect(decide(exception({ evidence: '', checkOutput: '', ciOutput: '' }), [])).toEqual({
      action: 'escalate',
      reason:
        'the required checks failed on abc1234 and the last run changed nothing, but the handoff kept no output of the checks to send back',
    })
  })

  it('sends work back to resolve a merge of the integration branch that conflicted', () => {
    const conflicted = exception({
      kind: 'base_conflict',
      head: 'abc1234def@41',
      evidence: 'merging workspace at abc1234 into factory/12 conflicts in src/a.ts',
      conflictsWith: 'workspace',
      conflictFiles: ['src/a.ts'],
    })
    expect(decide(conflicted, [])).toEqual({
      action: 'send_back',
      reason:
        'the factory could not merge workspace into the branch on its own (merging workspace at abc1234 into factory/12 conflicts in src/a.ts): sent back on its branch to resolve the conflict',
      note: conflictNote('workspace', ['src/a.ts']),
    })
  })

  it('escalates a conflicted merge that names no branch, or a task that pushed none', () => {
    const nameless = exception({ kind: 'base_conflict', evidence: 'conflicts' })
    expect(decide(nameless, [])).toEqual({
      action: 'escalate',
      reason:
        'the factory could not merge the integration branch on its own (conflicts), but the failure names no branch to merge',
    })
    const unpushed = exception({
      kind: 'base_conflict',
      head: 'none',
      conflictsWith: 'workspace',
      evidence: 'conflicts',
    })
    expect(decide(unpushed, []).action).toBe('escalate')
  })

  it('reviews again work whose review gave no usable verdict', () => {
    const unusable = exception({ kind: 'review_unusable', evidence: 'the review gave no verdict' })
    expect(decide(unusable, [])).toEqual({
      action: 'review_again',
      reason:
        'the review gave no usable verdict on abc1234 (the review gave no verdict): the same branch runs again to be reviewed',
    })
  })

  it('retries a stalled or orphaned run from the finding, as the panel does', () => {
    const stalled = exception({
      kind: 'stalled',
      evidence: 'no event for 50 minutes',
      findingId: 11,
    })
    expect(decide(stalled, [])).toEqual({
      action: 'retry_from_finding',
      findingId: 11,
      reason:
        'the supervisor found the run stalled (no event for 50 minutes): retried from its finding',
    })
    const orphaned = exception({ kind: 'orphaned', evidence: 'the job is gone', findingId: 12 })
    expect(decide(orphaned, [])).toMatchObject({ action: 'retry_from_finding', findingId: 12 })
  })

  it('escalates a finding that names none, since there is nothing to retry from', () => {
    expect(decide(exception({ kind: 'stalled', evidence: 'x' }), [])).toEqual({
      action: 'escalate',
      reason: 'the supervisor found the run stalled (x), but no finding was named to retry from',
    })
  })

  it('leaves the environment to a person past its automatic retries', () => {
    expect(decide(exception({ kind: 'environment', evidence: 'Status code 402' }), [])).toEqual({
      action: 'escalate',
      reason:
        'the environment failed past its automatic retries (Status code 402): credentials, spend limits and the GitHub App are for a person',
    })
  })

  it('scopes a review that did not converge, leaving the drafting to the next step', () => {
    const plateau = exception({
      kind: 'review_plateau',
      evidence: 'the reviewer still asked for changes after 3 attempts',
    })
    expect(decide(plateau, [])).toEqual({
      action: 'scope',
      reason:
        'the reviewer still asked for changes on abc1234 (the reviewer still asked for changes after 3 attempts): the requests are scoped, the rest filed as a follow-up, and the task sent back on its branch',
    })
  })

  it('escalates every other exception, saying it has no action for it', () => {
    for (const kind of ['handoff', 'failure'] as const) {
      expect(decide(exception({ kind, evidence: 'why' }), [])).toEqual({
        action: 'escalate',
        reason: `the coordinator has no action for ${kind} yet: why`,
      })
    }
  })

  it('escalates the exception after two applied actions of its family, naming them', () => {
    expect(MAX_APPLIED).toBe(2)
    const tried = [
      recorded({ action: 'retry_from_finding', exceptionKind: 'stalled', headSha: 'old0000aa' }),
      recorded({ action: 'review_again', exceptionKind: 'review_unusable', headSha: 'mid1111bb' }),
    ]
    expect(decide(exception({ kind: 'review_plateau' }), tried)).toEqual({
      action: 'escalate',
      reason:
        'the coordinator already applied retry_from_finding for stalled on old0000, review_again for review_unusable on mid1111 on this task: a person decides what comes next',
      limit: 'family',
    })
  })

  it('counts the reworks of the checks and the unblocking of the review apart', () => {
    const review = [
      recorded({ action: 'scope', exceptionKind: 'review_plateau', headSha: 'a1' }),
      recorded({ action: 'scope', exceptionKind: 'review_plateau', headSha: 'a2' }),
    ]
    const checks = [
      recorded({ action: 'send_back', exceptionKind: 'checks_red', headSha: 'b1' }),
      recorded({ action: 'merge_base', exceptionKind: 'checks_unchanged', headSha: 'b2' }),
    ]
    expect(decide(exception(), review).action).toBe('send_back')
    expect(decide(exception({ kind: 'review_plateau' }), checks).action).toBe('scope')
    expect(decide(exception(), checks).action).toBe('escalate')
    expect(decide(exception({ kind: 'review_plateau' }), review).action).toBe('escalate')
  })
})

describe('deciding a release of a repository', () => {
  const ready = (labels: string[][], over: Partial<TaskException> = {}) =>
    exception({
      kind: 'release_ready',
      head: 'dev1234567',
      evidence: '2 integrated issues wait for a release of paulo/app at dev1234: #40, #60',
      released: labels.map((l, i) => ({ issue: 40 + i, labels: l })),
      ...over,
    })

  it('releases the repository with a patch when no issue is a feature', () => {
    expect(decide(ready([['bug'], []]), [])).toEqual({
      action: 'release',
      bump: 'patch',
      reason:
        '2 integrated issues wait for a release of paulo/app at dev1234: #40, #60: released as a patch',
    })
  })

  it('retries a refused release the same way, saying it is the one retry on the head', () => {
    expect(decide(ready([['bug']], { kind: 'release_retry' }), [])).toEqual({
      action: 'release',
      bump: 'patch',
      reason:
        '2 integrated issues wait for a release of paulo/app at dev1234: #40, #60: the release on dev1234 was refused for a cause that ends by itself, so it is tried once more, as a patch',
    })
  })

  it('escalates a release whose issues it does not know', () => {
    expect(decide(ready([], { released: undefined }), [])).toMatchObject({ action: 'escalate' })
  })

  it('escalates a red release branch, calling nothing', () => {
    const blocked = exception({
      kind: 'release_blocked',
      head: 'dev1234567',
      evidence: 'CI failed',
    })
    expect(decide(blocked, [])).toEqual({
      action: 'escalate',
      reason:
        'the release branch is red (CI failed): the release train waits on dev1234 until it is green again, and a person looks at it',
    })
  })
})

describe('prioritising a task in the queue', () => {
  const blocked = exception({ kind: 'queue_blocked', head: 'a test', evidence: 'the test failed' })

  it('moves the task ahead', () => {
    expect(decide(blocked, [])).toMatchObject({ action: 'prioritise' })
  })
})

describe('an integration branch red for too long', () => {
  const BASE = {
    repository: 'getloopscale/loopzero',
    branch: 'workspace',
    sha: '1234567890',
    checks: ['lint'],
    commands: [],
  }
  const red = exception({
    kind: 'base_red',
    head: '1234567:lint@2026-11-17T09:00:00Z',
    evidence: 'the integration branch has been red for 3 hours on lint',
    base: BASE,
  })

  it('files the fix of the base, and the task keeps waiting', () => {
    expect(decide(red, [])).toEqual({
      action: 'fix_base',
      base: BASE,
      reason:
        'the integration branch has been red for 3 hours on lint: its fix is filed on getloopscale/loopzero as an issue for the factory, and the task keeps waiting for workspace to pass',
    })
  })

  it('escalates a red base whose repository is not known', () => {
    expect(decide({ ...red, base: undefined }, [])).toEqual({
      action: 'escalate',
      reason:
        'the integration branch has been red for 3 hours on lint, but the repository it fails on is not known: a person looks at why the integration branch fails',
    })
  })

  it('is decided again for the same check back on the same commit', () => {
    const before = recorded({
      exceptionKind: 'base_red',
      headSha: '1234567:lint@2026-11-17T09:00:00Z',
      action: 'fix_base',
      outcome: 'applied',
    })
    expect(seen(red, [before], 'auto')).toBe(true)
    expect(seen({ ...red, head: '1234567:lint@2026-11-17T11:00:00Z' }, [before], 'auto')).toBe(
      false,
    )
  })
})

describe('a failure the coordinator acts on', () => {
  const OUTPUT = 'quality (`pnpm quality`):\n~~~~text\nERROR: too long\n~~~~'

  it('sends checks still red back on their branch with what they printed on the head', () => {
    const red = exception({
      kind: 'checks_red',
      head: 'abc1234def@40',
      evidence: 'no pull request: "quality" failed at abc1234 (after 3 attempts)',
      checkOutput: OUTPUT,
    })
    expect(decide(red, [])).toEqual({
      action: 'send_back',
      reason:
        'the required checks still failed on abc1234 after the run\'s attempts (no pull request: "quality" failed at abc1234 (after 3 attempts)): sent back on its branch with what they printed',
      note: `The coordinator sent this back: the repository's required checks still failed on abc1234 after the run's attempts (no pull request: "quality" failed at abc1234 (after 3 attempts)). Start from the branch as it is and fix what they report.\n\n${OUTPUT}`,
    })
  })

  it('sends the merge failure and output back within the shared checks budget', () => {
    const evidence = '"quality" failed on the work merged with workspace at 07de7d1 (abc1234)'
    const red = exception({
      kind: 'checks_red_on_merge',
      head: 'abc1234def@40',
      evidence,
      checkOutput: OUTPUT,
    })
    const previous = recorded({ exceptionKind: 'checks_red', action: 'send_back' })
    expect(decide(red, [previous])).toMatchObject({
      action: 'send_back',
      note: expect.stringContaining(evidence),
    })
    expect(decide(red, [previous]).note).toContain(OUTPUT)
    expect(decide({ ...red, checkOutput: '' }, []).action).toBe('escalate')
    const merge = recorded({
      exceptionKind: 'checks_red_on_merge',
      action: 'send_back',
      headSha: 'old0001',
    })
    expect(decide(red, [previous, merge]).limit).toBe('family')
  })

  it('escalates checks still red whose output it could not find', () => {
    const red = exception({
      kind: 'checks_red',
      head: 'abc1234def@40',
      evidence: 'why',
      checkOutput: '',
    })
    expect(decide(red, [])).toEqual({
      action: 'escalate',
      reason:
        "the required checks still failed on abc1234 after the run's attempts (why), but no output of a failing check on that commit was found to send back",
    })
    expect(decide({ ...red, checkOutput: undefined }, []).action).toBe('escalate')
  })

  it('sends a run out of time back to continue from its branch with the smallest change', () => {
    const late = exception({ kind: 'out_of_time', head: 'abc1234def@41', evidence: 'no time left' })
    expect(decide(late, [])).toEqual({
      action: 'send_back',
      reason:
        'the run ran out of time on abc1234 (no time left): sent back on its branch to continue from where it stopped',
      note: "The coordinator sent this back: the last run ran out of time before it finished (no time left). Continue from the branch as it is now, without starting over. Finish the smallest change that satisfies the issue, and before you stop run only the tests of the files you touched: the factory runs the repository's checks after you.",
    })
  })

  it('sends an agent that changed nothing back once, with what was said, asking for the change or the proof', () => {
    const same = exception({
      kind: 'no_change',
      head: 'abc1234def@42',
      evidence: 'the agent made no change to the repository. The agent said: it is done',
    })
    expect(decide(same, [])).toEqual({
      action: 'send_back',
      reason:
        'the agent made no change on abc1234 (the agent made no change to the repository. The agent said: it is done): sent back once to make the change or show where the code already does it',
      note: 'The coordinator sent this back: the last run made no change to the repository, so nothing shows the issue is resolved. What the run recorded:\n\nthe agent made no change to the repository. The agent said: it is done\n\nMake the change the issue asks for. If the code already does what it asks, say so with the evidence: the file and the line that do it, and the test that proves it.',
    })
  })

  it('escalates an agent that changed nothing a second time', () => {
    const same = exception({ kind: 'no_change', head: 'abc1234def@50', evidence: 'nothing again' })
    const before = recorded({
      exceptionKind: 'no_change',
      action: 'send_back',
      headSha: 'abc1234def@42',
    })
    expect(decide(same, [before])).toEqual({
      action: 'escalate',
      reason:
        'the agent made no change on abc1234 again (nothing again), after it was already sent back once for that: a person decides what comes next',
    })
  })

  it('sends an agent that changed nothing back when the earlier one was not applied', () => {
    const same = exception({ kind: 'no_change', head: 'abc1234def@50', evidence: 'x' })
    for (const outcome of ['trial', 'refused', 'failed', 'escalated'] as const) {
      const before = recorded({ exceptionKind: 'no_change', action: 'send_back', outcome })
      expect(decide(same, [before]).action).toBe('send_back')
    }
    const other = recorded({ exceptionKind: 'out_of_time', action: 'send_back' })
    expect(decide(same, [other]).action).toBe('send_back')
    const retried = recorded({ exceptionKind: 'no_change', action: 'retry_from_finding' })
    expect(decide(same, [retried]).action).toBe('send_back')
  })

  it('escalates any of them on a task that never pushed, since there is no branch to continue', () => {
    for (const kind of ['checks_red', 'checks_red_on_merge', 'out_of_time', 'no_change'] as const) {
      expect(
        decide(exception({ kind, head: 'none', evidence: 'why', checkOutput: 'x' }), []),
      ).toEqual({
        action: 'escalate',
        reason: `the run failed (why), but it pushed no branch to send the work back on`,
      })
    }
  })

  const twoReworks = [
    recorded({ exceptionKind: 'checks_red', action: 'send_back', headSha: 'old1111@12' }),
    recorded({ exceptionKind: 'base_conflict', action: 'send_back', headSha: 'mid2222@20' }),
  ]
  const timeout = (head: string) => exception({ kind: 'out_of_time', head })
  const continued = (headSha: string) =>
    recorded({ exceptionKind: 'out_of_time', action: 'send_back', headSha })

  it('sends a timeout on a new commit back after two checks reworks', () => {
    expect(decide(timeout('abc1234def@40'), twoReworks).action).toBe('send_back')
  })

  it('escalates a timeout on an already tried commit across failure events', () => {
    for (const history of [[continued('old1111@12')], [twoReworks[0]], twoReworks]) {
      expect(decide(timeout('old1111@40'), history)).toMatchObject({
        action: 'escalate',
        limit: 'family',
      })
    }
  })

  it('limits timeout continuations to four per task', () => {
    const history: RecordedAction[] = []
    for (let i = 1; i <= 4; i++) {
      const head = `abc1234${i}@${i}`
      expect(decide(timeout(head), history).action).toBe('send_back')
      history.push(continued(head))
    }
    expect(decide(timeout('abc12345@5'), history)).toMatchObject({
      action: 'escalate',
      limit: 'family',
    })
  })

  it('leaves both checks reworks available after progressing timeouts', () => {
    const red = exception({ kind: 'checks_red', checkOutput: 'lint failed' })
    const history = [continued('a@1'), continued('b@2')]
    expect(decide(red, history).action).toBe('send_back')
    expect(decide(red, [...history, twoReworks[0]]).action).toBe('send_back')
    expect(decide(red, [...history, ...twoReworks]).action).toBe('escalate')
  })

  it('still charges a historical timeout on an unchanged commit to the checks family', () => {
    const history = [twoReworks[0], continued('old1111@13')]
    expect(decide(exception(), history).action).toBe('escalate')
  })

  it('ignores unapplied timeout decisions when measuring progress and limits', () => {
    const history = (['trial', 'refused', 'failed', 'escalated', 'deferred'] as const).map(
      (outcome) => ({ ...continued('abc1234def@39'), outcome }),
    )
    expect(decide(timeout('abc1234def@40'), history).action).toBe('send_back')
  })

  it('escalates checks failures after two checks reworks', () => {
    for (const kind of ['checks_red', 'checks_red_on_merge', 'no_change'] as const) {
      expect(decide(exception({ kind, checkOutput: 'x' }), twoReworks).action).toBe('escalate')
    }
  })
})

describe('a fact the coordinator could not read', () => {
  const NOW = new Date('2026-11-18T12:00:00Z')
  const unreadable = exception({
    kind: 'unknown',
    head: 'abc1234def',
    evidence: 'could not read x: fetch failed',
  })
  const waited = (minutesAgo: number, over: Partial<RecordedAction> = {}) =>
    recorded({
      exceptionKind: 'unknown',
      headSha: 'abc1234def',
      action: 'wait',
      outcome: 'deferred',
      at: new Date(NOW.getTime() - minutesAgo * 60_000),
      ...over,
    })

  it('is read again on the next passes the first time, recording when', () => {
    expect(UNKNOWN_LIMIT_MS).toBe(60 * 60_000)
    expect(decide(unreadable, [], NOW)).toEqual({
      action: 'wait',
      reason:
        'the coordinator could not tell what is wrong (could not read x: fetch failed): it reads it again on the next passes, and escalates it if it still cannot within an hour',
    })
  })

  it('waits quietly while it has been unreadable for less than an hour', () => {
    expect(decide(unreadable, [waited(10)], NOW)).toEqual({
      action: 'wait',
      quiet: true,
      reason:
        'the coordinator still could not tell what is wrong after 10 minutes (could not read x: fetch failed)',
    })
    expect(decide(unreadable, [waited(59)], NOW)).toMatchObject({ action: 'wait', quiet: true })
  })

  it('escalates once it has been unreadable for an hour', () => {
    expect(decide(unreadable, [waited(60)], NOW)).toEqual({
      action: 'escalate',
      reason:
        'the coordinator could not tell what is wrong for 60 minutes: could not read x: fetch failed',
    })
    expect(decide(unreadable, [waited(90), waited(5)], NOW)).toMatchObject({ action: 'escalate' })
  })

  it('starts again for a wait that is too old to be the same episode, or of another head or kind', () => {
    for (const old of [
      waited(2 * 60),
      waited(70, { headSha: 'other' }),
      waited(70, { exceptionKind: 'stalled' }),
      waited(70, { action: 'escalate' }),
      waited(70, { at: undefined }),
    ]) {
      expect(decide(unreadable, [old], NOW)).toMatchObject({ action: 'wait' })
      expect(decide(unreadable, [old], NOW).quiet).toBeUndefined()
    }
  })

  it('never counts a deferred row as a decision on its head', () => {
    for (const mode of ['trial', 'auto'] as const) {
      expect(seen(unreadable, [waited(10)], mode)).toBe(false)
    }
  })
})

describe('a security exception that waits for a fix upstream', () => {
  const security = exception({ kind: 'security', head: 'abc1234def', evidence: 'audit red' })
  const waitedOn = (over: Partial<RecordedAction> = {}) =>
    recorded({
      exceptionKind: 'security',
      headSha: 'abc1234def',
      action: 'wait',
      outcome: 'deferred',
      ...over,
    })

  it('counts its recorded wait as the decision on its head, in both modes', () => {
    for (const mode of ['trial', 'auto'] as const) {
      expect(seen(security, [waitedOn()], mode)).toBe(true)
    }
  })

  it('decides again on another head, and after a deferred row that was no wait', () => {
    expect(seen(security, [waitedOn({ headSha: 'other' })], 'auto')).toBe(false)
    expect(seen(security, [waitedOn({ action: 'escalate' })], 'auto')).toBe(false)
  })

  it('leaves the wait of an unreadable fact free for its next pass', () => {
    const unknown = exception({ kind: 'unknown', head: 'abc1234def', evidence: 'e' })
    expect(seen(unknown, [waitedOn({ exceptionKind: 'unknown' })], 'auto')).toBe(false)
  })
})

it('reserves a labelled approval handoff for the owner even when the pull conflicts', () => {
  const [hold] = recognise({
    taskId: 7,
    stage: 'handoff',
    headSha: 'abc1234def',
    last: readOf({ stage: 'handoff', id: 12, detail: { cause: 'owner_approval' } }),
    automaticRuns: readOf(0),
    findings: [],
    pullRequest: readOf({ conflicting: true, base: 'workspace' }),
  })
  expect(hold).toMatchObject({ kind: 'handoff', ownerOnly: true })
  expect(decide(hold!, []).action).toBe('escalate')
})

describe('work held for evaluation', () => {
  const held = (conflicting: boolean, base = 'integration') =>
    recognise({
      taskId: 7,
      stage: 'handoff',
      headSha: 'abc1234def',
      last: readOf({ stage: 'handoff', id: 12, detail: { cause: 'agent_configuration' } }),
      automaticRuns: readOf(0),
      findings: [],
      repository: { fullName: 'paulo/app', integrationBranch: 'integration' },
      pullRequest: readOf({ conflicting, base }),
    })[0]!

  it('merges the base into conflicting work held for evaluation', () => {
    const decision = decide(held(true), [])
    expect(decision.action).toBe('merge_base')
    expect(decision.note).toContain('integration')
  })

  it('escalates a conflict with a different base without spending a merge attempt', () => {
    expect(decide(held(true, 'workspace'), []).action).toBe('escalate')
  })

  it('escalates mergeable work held for evaluation', () => {
    expect(decide(held(false), []).action).toBe('escalate')
  })

  it('limits evaluation-hold merges to MAX_APPLIED', () => {
    const merges = ['first', 'second'].map((headSha) =>
      recorded({ exceptionKind: 'pull_conflict', action: 'merge_base', headSha }),
    )
    expect(decide(held(true), merges.slice(0, 1)).action).toBe('merge_base')
    expect(decide(held(true), merges)).toMatchObject({ action: 'escalate', limit: 'family' })
  })
})

describe('the handoffs of an integration that waited for the required checks', () => {
  it('merges the base with no agent into a pull request that still conflicts with it', () => {
    const decided = decide(
      exception({ kind: 'pull_conflict', evidence: 'conflicts', conflictsWith: 'workspace' }),
      [],
    )
    expect(decided).toMatchObject({ action: 'merge_base' })
    expect(decided.note).toContain('The coordinator merges workspace into this branch')
    expect(decided.note).toContain('No agent runs')
  })

  it('merges the base again into a pull request that still conflicts after an applied merge of it', () => {
    const merged = recorded({ exceptionKind: 'pull_conflict', action: 'merge_base' })
    const decided = decide(
      exception({ kind: 'pull_conflict', evidence: 'conflicts', conflictsWith: 'workspace' }),
      [merged],
    )
    expect(decided).toMatchObject({ action: 'merge_base' })
    expect(decided.note).toContain('The coordinator merges workspace into this branch again')
    expect(decided.note).toContain('the merge agent resolves what conflicts')
  })

  it('merges the base with no agent once it passes the checks again', () => {
    const decided = decide(exception({ kind: 'base_fixed', mergeFrom: 'workspace' }), [])
    expect(decided).toMatchObject({ action: 'merge_base' })
    expect(decided.note).toContain('The coordinator merges workspace into this branch')
  })

  it('escalates either one when the integration branch is not known', () => {
    expect(decide(exception({ kind: 'pull_conflict' }), []).action).toBe('escalate')
    expect(decide(exception({ kind: 'base_fixed' }), []).action).toBe('escalate')
  })

  it('sends checks that still fail back on the branch with what they reported', () => {
    const decided = decide(exception({ kind: 'ci_red', evidence: 'CI:\nboom' }), [])
    expect(decided).toMatchObject({ action: 'send_back' })
    expect(decided.note).toContain('CI:\nboom')
    const logged = decide(exception({ kind: 'ci_red', evidence: '', ciOutput: 'CI (u): x' }), [])
    expect(logged.note).toContain('CI (u): x')
    expect(logged.reason).toContain('GitHub Actions')
  })

  it('escalates checks that still fail when nothing said what failed', () => {
    expect(decide(exception({ kind: 'ci_red', evidence: '' }), []).action).toBe('escalate')
  })

  it('counts each of them as a rework of the checks', () => {
    const two = [
      recorded({ exceptionKind: 'ci_red', action: 'send_back', headSha: 'c1' }),
      recorded({ exceptionKind: 'base_fixed', action: 'merge_base', headSha: 'c2' }),
    ]
    expect(decide(exception({ kind: 'pull_conflict', conflictsWith: 'w' }), two).action).toBe(
      'escalate',
    )
    expect(decide(exception({ kind: 'review_plateau' }), two).action).toBe('scope')
  })
})

describe('a rework after the review that broke the checks', () => {
  const broke = (over: Partial<TaskException> = {}) =>
    exception({
      kind: 'checks_broke_after_review',
      head: 'abc1234def@70',
      evidence: 'the last rework broke the checks ("quality" failed at bad0000)',
      checkOutput: 'quality (`pnpm quality`):\n~~~~text\nERROR: broke it\n~~~~',
      ...over,
    })

  it('sends the task back on its branch with what the broken checks printed', () => {
    const decided = decide(broke(), [])
    expect(decided.action).toBe('send_back')
    expect(decided.note).toContain('ERROR: broke it')
    expect(decided.note).toContain('abc1234')
    expect(decided.reason).toContain('the checks reported')
  })

  it('takes what GitHub Actions logged when the factory kept no output', () => {
    const decided = decide(broke({ checkOutput: '', ciOutput: 'CI (u): boom' }), [])
    expect(decided).toMatchObject({ action: 'send_back' })
    expect(decided.note).toContain('CI (u): boom')
    expect(decided.reason).toContain('GitHub Actions')
  })

  it('escalates when nothing said what the checks reported', () => {
    expect(decide(broke({ checkOutput: '' }), []).action).toBe('escalate')
  })

  it('counts as a rework of the checks', () => {
    const two = [
      recorded({ exceptionKind: 'checks_broke_after_review', action: 'send_back', headSha: 'c1' }),
      recorded({ exceptionKind: 'ci_red', action: 'send_back', headSha: 'c2' }),
    ]
    expect(decide(broke(), two).action).toBe('escalate')
    expect(decide(exception({ kind: 'review_plateau' }), two).action).toBe('scope')
  })
})

describe('a publication that keeps the release train waiting', () => {
  const stalled = exception({
    kind: 'publication_stalled',
    head: 'publication:52',
    evidence: 'publication 52 of paulo/app has waited 5 hours',
  })

  it('is escalated even after the task used up its reworks, which it does not count', () => {
    const two = [
      recorded({ exceptionKind: 'publication_stalled', action: 'escalate', outcome: 'escalated' }),
      recorded({ exceptionKind: 'ci_red', action: 'send_back', headSha: 'c1' }),
      recorded({ exceptionKind: 'checks_red', action: 'send_back', headSha: 'c2' }),
    ]
    expect(decide(stalled, two).reason).toContain('publication 52')
  })
})

describe('rerunning the checks that passed on the own run of the factory', () => {
  const rerunnable = exception({ rerunnable: true, head: 'abc1234def@9' })
  const rerun = (over: Partial<RecordedAction> = {}) =>
    recorded({ action: 'rerun_checks', exceptionKind: 'checks_unchanged', ...over })

  it('reruns the failed jobs of a commit GitHub failed and the factory passed', () => {
    expect(decide(rerunnable, [])).toMatchObject({ action: 'rerun_checks' })
  })

  it('reruns once per commit, whatever the identity of the exception', () => {
    const before = rerun({ headSha: 'abc1234def@3' })
    expect(rerunDone([before], 'abc1234def@9')).toBe(true)
    expect(rerunDone([before], 'other00@9')).toBe(false)
    expect(rerunDone([rerun({ outcome: 'refused' })], 'old0000')).toBe(false)
    expect(decide(rerunnable, [before]).action).not.toBe('rerun_checks')
  })

  it('never reruns in a repository that keeps its own merge: the work goes back with what failed (#1573)', () => {
    const kept = exception({
      rerunnable: true,
      pullRequestDelivery: true,
      head: 'abc1234def@9',
      evidence: '',
      checkOutput: 'lint: boom',
    })
    const d = decide(kept, [])
    expect(d.action).toBe('send_back')
    expect(d.note).toContain('lint: boom')
  })

  it('escalates in such a repository when nothing said what failed (#1573)', () => {
    const silent = exception({ rerunnable: true, pullRequestDelivery: true, evidence: '' })
    expect(decide(silent, [])).toMatchObject({ action: 'escalate' })
  })

  it('a question of the builder that waited is escalated, for the unblocker to answer', () => {
    const asked = exception({ kind: 'builder_question', head: 'question:4', evidence: 'A or B?' })
    expect(decide(asked, [])).toMatchObject({ action: 'escalate' })
  })
})

describe('a review that keeps finding one defect class (#1354)', () => {
  const sameDefect = exception({
    kind: 'review_same_defect',
    evidence: 'the reviewer still asked for changes after 3 attempts',
    defect: 'the verdict parser misreads prose',
  })

  it('changes the design instead of scoping it', () => {
    const decided = decide(sameDefect, [])
    expect(decided.action).toBe('redesign')
    expect(decided.reason).toContain('the verdict parser misreads prose')
  })

  it('still scopes a plateau whose rounds found different things', () => {
    expect(decide(exception({ kind: 'review_plateau' }), []).action).toBe('scope')
  })

  it('counts in the review family: after two applied review actions it is a person’s', () => {
    const two = [
      recorded({ action: 'scope', exceptionKind: 'review_plateau', headSha: 'a1' }),
      recorded({ action: 'review_again', exceptionKind: 'review_unusable', headSha: 'a2' }),
    ]
    expect(decide(sameDefect, two)).toMatchObject({ action: 'escalate', limit: 'family' })
    const redesigned = [
      recorded({ action: 'redesign', exceptionKind: 'review_same_defect', headSha: 'a1' }),
    ]
    expect(decide(exception({ kind: 'review_unusable' }), redesigned).action).toBe('review_again')
    expect(
      decide(exception({ kind: 'review_plateau' }), [...redesigned, ...redesigned]).action,
    ).toBe('escalate')
  })

  it('gives a task at most one redesign, even with room left in the family', () => {
    const once = [
      recorded({ action: 'redesign', exceptionKind: 'review_same_defect', headSha: 'a1b2c3d4' }),
    ]
    const second = decide(sameDefect, once)
    expect(second).toMatchObject({ action: 'escalate', limit: 'family' })
    expect(second.reason).toContain('already changed the design on a1b2c3d')
  })

  it('does not count a redesign that was only recorded in trial or refused', () => {
    for (const outcome of ['trial', 'refused', 'escalated'] as const) {
      const row = recorded({ action: 'redesign', exceptionKind: 'review_same_defect', outcome })
      expect(decide(sameDefect, [row]).action).toBe('redesign')
    }
  })
})
