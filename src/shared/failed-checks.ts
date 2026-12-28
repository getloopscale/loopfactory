/**
 * Which checks of a task failed in its latest verification, and the lines of their output that say why (#1593).
 * The inbox and the task's main view both read it, so a failed check is seen before the evidence tab is opened.
 */

/** What a row of evidence needs for the choice: its order, its check, its commit and its result. */
export type CheckRow = { id: number; name: string; sha: string; passed: boolean }

/**
 * The checks that failed in the latest verification: the commit of the newest row, and for each check the last
 * row on that commit. A check that failed on an older commit, or failed and then passed, is not returned.
 */
export function failedChecksOf<R extends CheckRow>(rows: readonly R[]): R[] {
  if (rows.length === 0) return []
  const newest = rows.reduce((a, b) => (b.id > a.id ? b : a))
  const last = new Map<string, R>()
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (row.sha === newest.sha) last.set(row.name, row)
  }
  return [...last.values()].filter((r) => !r.passed)
}

/**
 * A line that reads as a failure in the output of a test runner or a build. Case matters: a TAP summary such as
 * `# fail 1` is not a failure line, while `FAIL` from a runner is.
 */
const FAILURE = /\bnot ok\b|\bFAIL(ED)?\b|✗|×|✖|\b[Ee]rror\b|\bfailed\b/

/**
 * A few lines of a check's output that say why it failed: the lines that read as failures, else the last lines
 * that are not empty. Each line and the whole are cut, so it fits on a card.
 */
export function failureExcerpt(output: string, lines = 3, max = 300): string {
  const all = output
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '')
  const failing = all.filter((l) => FAILURE.test(l))
  const chosen = (failing.length > 0 ? failing.slice(0, lines) : all.slice(-lines)).map((l) =>
    l.length > 160 ? `${l.slice(0, 159)}…` : l,
  )
  const text = chosen.join('\n')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
