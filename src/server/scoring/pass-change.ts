import type { ComparedChange } from '../github/pulls'
import type { PassRun } from '../trace/spans'

import type { TaskHistory } from './evidence'

/**
 * Which change a builder pass made (#2041): the commit it pushed and the commit it started from, read from the push
 * event the run recorded after the pass (`notePushed` in `factory/stages.ts`). Only that pass's push is taken, never
 * the task's current head, its pull request, an automatic fix or a later pass's push, and nothing that became of the
 * work after it (a review, a send-back, a release) is read. A push the run did not record its commits for, or more
 * than one, is said to be unavailable, never guessed.
 */

export type CommitPair = { from: string; sha: string }

export type PassCommits = { kind: 'pair'; pair: CommitPair } | { kind: 'none'; reason: string }

/** The change shown to a judge: the files and patches of the pass's commits, or why they are not shown. */
export type PassChange =
  | ({ kind: 'change' } & CommitPair & ComparedChange)
  | { kind: 'unavailable'; reason: string; pair?: CommitPair }

/** Reads what `sha` changes since `from` on a repository (`comparedChange` on GitHub). */
export type ReadChange = (repository: string, from: string, sha: string) => Promise<ComparedChange>

const record = (detail: unknown): Record<string, unknown> =>
  typeof detail === 'object' && detail !== null ? (detail as Record<string, unknown>) : {}

const isSha = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value)

/**
 * The commits of one builder pass, from its task's history. The pass's push is a `push` event marked `builder` after
 * the pass ended and before the next builder or merger pass of the task ended. Pure.
 */
export function passCommitsOf(history: TaskHistory, run: Pick<PassRun, 'at'>): PassCommits {
  const end = run.at.getTime()
  const next = history.passes
    .map((p) => p.at.getTime())
    .filter((at) => at > end)
    .sort((a, b) => a - b)[0]
  const pushes = history.stages.filter(
    (event) =>
      event.stage === 'push' &&
      event.at.getTime() >= end &&
      (next === undefined || event.at.getTime() < next),
  )
  const builders = pushes.filter((event) => record(event.detail).builder === true)
  const paired = builders.filter((event) => {
    const detail = record(event.detail)
    return isSha(detail.from) && isSha(detail.sha)
  })
  if (paired.length === 1) {
    const detail = record(paired[0]!.detail)
    return { kind: 'pair', pair: { from: detail.from as string, sha: detail.sha as string } }
  }
  if (paired.length > 1) {
    return {
      kind: 'none',
      reason: `${paired.length} pushes follow this pass, so which change is its own cannot be told`,
    }
  }
  if (builders.length > 0) {
    return { kind: 'none', reason: 'the push of this pass did not record a pushed commit' }
  }
  // A task none of whose pushes recorded its commits ran before the factory recorded them.
  const recorded = history.stages.some(
    (event) => event.stage === 'push' && 'sha' in record(event.detail),
  )
  if (pushes.length > 0 && !recorded) {
    return {
      kind: 'none',
      reason: 'this pass was pushed before the factory recorded the commits of a push',
    }
  }
  return { kind: 'none', reason: 'no push of this pass is recorded: it may have pushed nothing' }
}

/**
 * The change of one builder pass: its commits, then what GitHub says they change. A comparison GitHub refuses is
 * unavailable with why, and so is a pass whose commits are not known or a judge given no way to read them.
 */
export async function passChangeOf(
  history: TaskHistory,
  run: Pick<PassRun, 'at'>,
  repository: string,
  read: ReadChange | undefined,
): Promise<PassChange> {
  const commits = passCommitsOf(history, run)
  if (commits.kind === 'none') return { kind: 'unavailable', reason: commits.reason }
  const { pair } = commits
  if (!read) return { kind: 'unavailable', reason: 'the change could not be read here', pair }
  try {
    return { kind: 'change', ...pair, ...(await read(repository, pair.from, pair.sha)) }
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    return { kind: 'unavailable', reason: `the change could not be read: ${why}`, pair }
  }
}
