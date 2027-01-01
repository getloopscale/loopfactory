import { redactSecrets } from '../factory/transcript'
import type { PassEvent, PassRun, PassTask } from '../trace/spans'

import type { SeriesBand } from './outcome'
import type { PassChange } from './pass-change'
import type { Scorer } from './scorers'

/**
 * What a judge reads of one pass: its numbers, the issue when the scorer needs it, and its steps. Pure. A long
 * pass is shown by its start and its end, with the number of steps left out said in between, so the judge never
 * takes a cut transcript for a short pass.
 */

const STEP_MAX = 700
const HEAD_CHARS = 12_000
const TAIL_CHARS = 28_000
const ISSUE_MAX = 6_000

export type PassIssue = { title: string; body: string }

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)} [cut: ${text.length - max} more characters]`

const step = (event: PassEvent) =>
  `[${event.seq}] ${event.kind}${event.tool ? ` ${event.tool}` : ''}: ${cut(event.content, STEP_MAX)}`

/** The steps as lines, whole when they fit and otherwise the first and the last of them. */
export function transcriptOf(events: readonly PassEvent[]): string {
  return headAndTail(events.map(step), HEAD_CHARS, TAIL_CHARS, 'steps')
}

/** The lines of a text whole when they fit, else the first ones to `head` characters and the last to `tail`. */
function headAndTail(lines: readonly string[], head: number, tail: number, what: string): string {
  const total = lines.reduce((sum, line) => sum + line.length + 1, 0)
  if (total <= head + tail) return lines.join('\n')
  const first: string[] = []
  let used = 0
  for (const line of lines) {
    if (used + line.length + 1 > head) break
    first.push(line)
    used += line.length + 1
  }
  const last: string[] = []
  used = 0
  for (let i = lines.length - 1; i >= first.length; i--) {
    const line = lines[i]!
    if (used + line.length + 1 > tail) break
    last.unshift(line)
    used += line.length + 1
  }
  const omitted = lines.length - first.length - last.length
  return [...first, `[... ${omitted} ${what} left out here ...]`, ...last].join('\n')
}

const FILES_MAX = 200
const PATCH_LINE_MAX = 700

/**
 * The change a builder pass pushed (#2041), for a `task_compliance` judge: the commits, every file with its status,
 * then the patches, each line cut as a step is and the whole cut to the transcript's start and end. Secrets are
 * redacted before anything is cut, so a cut never leaves half a secret. A patch GitHub did not show, a file list it
 * cut, or a change that could not be read is said, never left for the judge to take as no change.
 */
export function changeOf(change: PassChange): string {
  if (change.kind === 'unavailable') {
    return redactSecrets(
      [
        `The change of this pass is not available: ${change.reason}.`,
        ...(change.pair
          ? [`It pushed commit ${change.pair.sha}, started from commit ${change.pair.from}.`]
          : []),
        'Judge what it changed from the transcript alone, and do not take this for a pass that changed nothing.',
      ].join('\n'),
    )
  }
  const files = change.files
  const listed = files.slice(0, FILES_MAX).map((f) => {
    const renamed = f.previousPath ? ` (from ${f.previousPath})` : ''
    const shown = f.patch === undefined ? ', no patch shown by GitHub (binary or too large)' : ''
    return `${f.status} ${f.path}${renamed}${shown}`
  })
  const header = [
    `Commit ${change.sha}, pushed by this pass, compared with commit ${change.from}, where it started.`,
    `Files changed: ${files.length}${change.truncated ? ', at the most GitHub lists, so there may be more' : ''}`,
    ...listed,
    ...(files.length > FILES_MAX
      ? [`[... ${files.length - FILES_MAX} more files left out ...]`]
      : []),
  ]
  const patches = files
    .filter((f) => f.patch !== undefined && f.patch !== '')
    .flatMap((f) => [
      `--- ${f.path}`,
      ...redactSecrets(f.patch!)
        .split('\n')
        .map((line) => cut(line, PATCH_LINE_MAX)),
    ])
  const body = patches.length
    ? headAndTail(patches, HEAD_CHARS, TAIL_CHARS, 'patch lines')
    : 'No patch to show.'
  return [...header.map(redactSecrets), '', 'Patches:', body].join('\n')
}

const count = (events: readonly PassEvent[], kind: PassEvent['kind']) =>
  events.filter((event) => event.kind === kind).length

/** How often each tool was called, most called first. */
export function toolCalls(events: readonly PassEvent[]): [string, number][] {
  const calls = new Map<string, number>()
  for (const event of events) {
    if (event.kind !== 'tool_use' || !event.tool) continue
    calls.set(event.tool, (calls.get(event.tool) ?? 0) + 1)
  }
  return [...calls].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

const known = (value: number | string | null, unit = '') =>
  value === null ? 'not recorded' : `${value}${unit}`

/**
 * The band an `efficiency` pass is held to (#1812): for its role over the period its outcome label reads, the mean
 * and the upper band of cost and of steps (undefined with too few passes), and whether the pass ran out of time.
 */
export type PassBand = {
  role: string
  cost: SeriesBand | undefined
  steps: SeriesBand | undefined
  outOfTime: boolean
}

const bandLine = (name: string, band: SeriesBand | undefined, show: (n: number) => string) =>
  band
    ? `${name} of the role's passes: mean ${show(band.mean)}, upper band ${show(band.upper)}`
    : `${name} of the role's passes: too few passes for a band`

/** The band of the pass as lines. */
export function bandFacts(band: PassBand): string[] {
  return [
    `band of the ${band.role} role over the period, past which a pass is held to be wasteful:`,
    bandLine('cost', band.cost, (n) => `${n.toFixed(2)} USD`),
    bandLine('steps', band.steps, (n) => String(Math.round(n))),
    `ran out of time: ${band.outOfTime ? 'yes' : 'no'}`,
  ]
}

/** The numbers of the pass, one per line, with the band of its role when given. */
export function passFacts(
  run: PassRun,
  task: PassTask,
  events: readonly PassEvent[],
  band?: PassBand,
): string {
  const tools = toolCalls(events)
  return [
    `role: ${run.role}`,
    `repository: ${task.repository}`,
    `agent: ${run.harness}, model ${known(run.model)}, effort ${known(run.effort)}`,
    `attempt of the task: ${run.attempt}`,
    `ended: ${run.ok ? 'ok' : 'with an error'}`,
    `duration: ${Math.round(run.durationMs / 1000)} s`,
    `tokens in: ${known(run.tokensIn)}, tokens out: ${known(run.tokensOut)}`,
    `cost: ${known(run.costUsd === null ? null : run.costUsd.toFixed(2), ' USD')}`,
    `steps: ${events.length} (${count(events, 'message')} messages, ${count(events, 'tool_use')} tool calls, ${count(events, 'error')} errors)`,
    `tool calls: ${tools.length ? tools.map(([tool, n]) => `${tool} ${n}`).join(', ') : 'none'}`,
    ...(band ? bandFacts(band) : []),
  ].join('\n')
}

/**
 * A closing tag inside data would end the block it is in, so it is written so that it does not. The judge is
 * told that everything inside a block is data.
 */
const inert = (text: string) =>
  text.replace(/<\/(pass-facts|issue|transcript|task-history|task-so-far|change)>/gi, '<\\/$1>')

/** The message one judge gets for one pass. */
export function judgeMessage(input: {
  scorer: Scorer
  run: PassRun
  task: PassTask
  events: readonly PassEvent[]
  issue?: PassIssue
  /** The band of the pass's role, given to an `efficiency` judge (#1812). */
  band?: PassBand
  /** The task's history, given to a `task_compliance` judge so it sees what the pass owed (#1946). */
  history?: TaskHistory
  /** The change the pass pushed, given to a `task_compliance` judge (#2041). */
  change?: PassChange
}): string {
  const { scorer, run, task, events, issue, band, history, change } = input
  const parts = [
    `Scorer: ${scorer.key}`,
    '',
    '<pass-facts>',
    passFacts(run, task, events, band),
    '</pass-facts>',
  ]
  if (issue) {
    parts.push('', '<issue>', inert(`${issue.title}\n\n${cut(issue.body, ISSUE_MAX)}`), '</issue>')
  }
  if (history) {
    parts.push('', '<task-so-far>', inert(taskSoFarOf(history, run)), '</task-so-far>')
  }
  if (change) parts.push('', '<change>', inert(changeOf(change)), '</change>')
  parts.push('', '<transcript>', inert(transcriptOf(events)), '</transcript>')
  return parts.join('\n')
}

/** What a scorer of a task reads of it (#1236), oldest first in each list. */
export type TaskHistory = {
  reviews: {
    round: number
    sha: string
    verdict: 'approve' | 'changes' | 'invalid'
    summary: string
    findings: unknown
    at: Date
  }[]
  stages: { stage: string; detail: unknown; at: Date }[]
  passes: {
    role: string
    /** The pass answered a message of the owner, a guided send-back among them. */
    conversation: boolean
    attempt: number
    ok: boolean
    durationMs: number
    costUsd: number | null
    at: Date
  }[]
}

const SUMMARY_MAX = 600
const FINDING_MAX = 500
const FINDINGS_MAX = 20
const DETAIL_VALUE_MAX = 300
const DETAIL_KEYS_MAX = 12
const HISTORY_MAX = 40_000

/**
 * Whether a task may show rework. Only a task whose history affirms the opposite is clean: at least one review round,
 * every one an approval, no send-back or retry (an `intake` event that records a `decision`, a person's or the
 * factory's own), no build that was a rework or a later attempt, no failure, no handoff and one builder pass. Anything
 * else goes to the judge.
 */
export function reworkSeen(history: TaskHistory): boolean {
  if (history.reviews.length === 0) return true
  if (history.reviews.some((r) => r.verdict !== 'approve')) return true
  if (history.passes.filter((p) => p.role === 'builder').length > 1) return true
  return history.stages.some((event) => {
    if (event.stage === 'failed' || event.stage === 'handoff') return true
    const detail = (event.detail ?? {}) as Record<string, unknown>
    if (event.stage === 'intake') return detail.decision !== undefined
    if (event.stage !== 'build') return false
    return (
      detail.rework === true ||
      detail.conversation === true ||
      (typeof detail.attempt === 'number' && detail.attempt > 1)
    )
  })
}

const asFindings = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((f): f is Record<string, unknown> => typeof f === 'object' && f !== null)
    : []

const said = (value: unknown, max: number) => (typeof value === 'string' ? cut(value, max) : '')

function findingLine(finding: Record<string, unknown>): string {
  const where = said(finding.file, 200)
  const kind = said(finding.class, 100)
  return `  - ${said(finding.severity, 20) || 'unrated'}${where ? ` ${where}` : ''}${kind ? ` (${kind})` : ''}: ${said(finding.issue, FINDING_MAX)}`
}

/**
 * The scalar values a stage recorded, each cut, by key: enough to tell a rework, a send-back or a failure apart. The
 * keys are sorted, since Postgres keeps no order of a `jsonb` object's keys.
 */
function detailOf(detail: unknown): string {
  if (typeof detail !== 'object' || detail === null) return ''
  const parts = Object.entries(detail as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .slice(0, DETAIL_KEYS_MAX)
    .map(
      ([key, value]) =>
        `${key}=${typeof value === 'string' ? cut(value, DETAIL_VALUE_MAX) : value}`,
    )
  return parts.length ? ` ${parts.join(' ')}` : ''
}

/** The history of a task as lines: its review rounds with each finding, then its stages, then its passes. */
export function historyOf(history: TaskHistory): string {
  const reviews = history.reviews.flatMap((r, i) => {
    const findings = asFindings(r.findings)
    return [
      `[review ${i + 1}] round ${r.round}, ${r.verdict}, commit ${r.sha.slice(0, 12)}, ${r.at.toISOString()}: ${cut(r.summary, SUMMARY_MAX)}`,
      ...findings.slice(0, FINDINGS_MAX).map(findingLine),
      ...(findings.length > FINDINGS_MAX
        ? [`  [... ${findings.length - FINDINGS_MAX} more findings left out ...]`]
        : []),
    ]
  })
  const stages = history.stages.map(
    (event, i) =>
      `[stage ${i + 1}] ${event.at.toISOString()} ${event.stage}${detailOf(event.detail)}`,
  )
  const passes = history.passes.map(
    (p, i) =>
      `[pass ${i + 1}] ${p.at.toISOString()} ${p.role}${p.conversation ? ' (a message of the owner)' : ''} attempt ${p.attempt}, ${p.ok ? 'ok' : 'with an error'}, ${Math.round(p.durationMs / 1000)} s, cost ${known(p.costUsd === null ? null : p.costUsd.toFixed(2), ' USD')}`,
  )
  const text = [
    `Review rounds: ${history.reviews.length} (${history.reviews.filter((r) => r.verdict === 'changes').length} asked for changes)`,
    ...reviews,
    '',
    `Stages: ${history.stages.length}`,
    ...stages,
    '',
    `Builder and merger passes: ${history.passes.length}`,
    ...passes,
  ].join('\n')
  return cut(text, HISTORY_MAX)
}

const SO_FAR_MAX = 12_000

/**
 * What one builder pass owed, from its task's history (#1946): its place among the task's builder passes, the
 * builder passes before it, and what was recorded since the last of them and before it ended: the review rounds with
 * their findings (one that asked for changes is what sent it back) and the stages (a failed check, a send-back, a
 * rework build). A first pass owed the issue; a later one owes what it was sent back with, and what the issue asks
 * that the earlier passes did not deliver. Nothing recorded after the pass is shown.
 */
export function taskSoFarOf(history: TaskHistory, run: Pick<PassRun, 'at'>): string {
  const end = run.at.getTime()
  const earlier = history.passes.filter((p) => p.role === 'builder' && p.at.getTime() < end)
  const from = earlier.length ? earlier[earlier.length - 1]!.at.getTime() : -Infinity
  const inWindow = (at: Date) => at.getTime() > from && at.getTime() <= end
  const passes = earlier.map(
    (p, i) =>
      `[earlier pass ${i + 1}] ${p.at.toISOString()} builder${p.conversation ? ' (a message of the owner)' : ''} attempt ${p.attempt}, ${p.ok ? 'ok' : 'with an error'}`,
  )
  const reviews = history.reviews
    .filter((r) => inWindow(r.at))
    .flatMap((r) => {
      const findings = asFindings(r.findings)
      return [
        `[review] round ${r.round}, ${r.verdict}, commit ${r.sha.slice(0, 12)}, ${r.at.toISOString()}: ${cut(r.summary, SUMMARY_MAX)}`,
        ...findings.slice(0, FINDINGS_MAX).map(findingLine),
        ...(findings.length > FINDINGS_MAX
          ? [`  [... ${findings.length - FINDINGS_MAX} more findings left out ...]`]
          : []),
      ]
    })
  const stages = history.stages
    .filter((event) => inWindow(event.at))
    .map((event) => `[stage] ${event.at.toISOString()} ${event.stage}${detailOf(event.detail)}`)
  const text = [
    earlier.length === 0
      ? 'This is the first builder pass of the task: it owed what the issue asks.'
      : `This is builder pass ${earlier.length + 1} of the task: it owed what it was sent back with below, and what the issue asks that the earlier passes did not deliver.`,
    '',
    `Earlier builder passes: ${earlier.length}`,
    ...passes,
    '',
    earlier.length === 0
      ? `Recorded before this pass ended: ${reviews.length + stages.length}`
      : `Recorded since the last earlier pass and before this one ended: ${reviews.length + stages.length}`,
    ...reviews,
    ...stages,
  ].join('\n')
  return cut(text, SO_FAR_MAX)
}

/** The message one judge of a task gets: the task, its issue and its history. */
export function taskJudgeMessage(input: {
  scorer: Scorer
  task: PassTask
  history: TaskHistory
  issue?: PassIssue
}): string {
  const { scorer, task, history, issue } = input
  const parts = [`Scorer: ${scorer.key}`, '', `Repository: ${task.repository}`]
  if (issue) {
    parts.push('', '<issue>', inert(`${issue.title}\n\n${cut(issue.body, ISSUE_MAX)}`), '</issue>')
  }
  parts.push('', '<task-history>', inert(historyOf(history)), '</task-history>')
  return parts.join('\n')
}
