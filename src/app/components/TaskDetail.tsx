import { Button, Table, Textarea } from '@getloopscale/ui'
import {
  Bot,
  CircleCheck,
  CircleHelp,
  CircleX,
  Clock,
  Eye,
  FlaskConical,
  PackageCheck,
  PanelRightClose,
  PanelRightOpen,
  Rocket,
  ShieldCheck,
  Workflow,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { MetaLine } from 'loopzero-ui/meta-line'

import { failedChecksOf, failureExcerpt } from '../../shared/failed-checks'
import {
  type ReviewView,
  type RunView,
  type TaskCard,
  type TaskDetail,
  type TimelineEvent,
} from '../../shared/panel'
import { Pass, StageBadge } from './Badges'
import { CoordinatorActions } from './CoordinatorActions'
import { PlanSection } from './PlanSection'
import { WatchPanel } from './WatchPanel'
import { Conversation } from './Conversation'
import { Changes } from './Changes'
import { TaskTimeline } from './TaskTimeline'
import { TaskActions, actionsOf } from './TaskActions'
import { useTranscript } from './Transcript'
import { AgentIcon } from './cockpit/AgentIcon'
import { Assist } from './Assist'
import { PageHeader, Quiet, READABLE, Row, RowIcon, Rows, STACK, Surface } from './ui/Surface'
import { ItemId } from './ui/ItemId'
import { ago, money, shortSha, stallWords } from '../lib/format'
import { useCopy } from '../lib/copy'
import { post } from '../lib/api'
import { CI_TONE } from './Ci'
import { useResource } from '../lib/live'
import { useWidth } from '../lib/media'

/** Inside the frame of a tabbed task, the well its blocks sit in, under the head. */
const WELL = 'flex min-w-0 flex-col gap-3 bg-background px-3 pb-3'

const TASK_TABS = ['timeline', 'activity', 'changes', 'runs', 'evidence', 'reviews'] as const
/** In one column the conversation is a tab too, and the first. */
const PANES = ['conversation', ...TASK_TABS] as const
type TaskTab = (typeof PANES)[number]

/**
 * One tab of the task's side: beside the conversation only the chosen one shows, and the others stay in the
 * page; stacked, every one shows.
 */
function TaskPane({
  id,
  active,
  split,
  children,
}: {
  id: TaskTab
  active: TaskTab
  split: boolean
  children: ReactNode
}) {
  return (
    <div
      data-pane={id}
      className={
        split ? (active === id ? `min-h-0 flex-1 overflow-y-auto ${STACK}` : 'hidden') : STACK
      }
    >
      {children}
    </div>
  )
}

/** Which of the three shapes the task takes, and the tab it shows in the ones that have tabs. */
type Layout = 'workbench' | 'tabbed' | 'stack'

/** The frame of the whole task in each shape. */
const FRAME: Record<Layout, string> = {
  workbench: 'grid h-full min-h-0 gap-4',
  // One frame for the head, the tabs and what the chosen tab shows: they open and close together.
  tabbed: 'flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card',
  stack: STACK,
}

/**
 * How wide the side is beside the conversation. A change is read in lines of code, so its tab takes more
 * than half; closed, the conversation has the page.
 */
type SideWidth = 'narrow' | 'wide' | 'closed'
const COLUMNS: Record<SideWidth, string> = {
  narrow: 'grid-cols-[minmax(0,1fr)_minmax(380px,34%)]',
  wide: 'grid-cols-[minmax(0,1fr)_minmax(480px,56%)]',
  closed: 'grid-cols-1',
}

/** The frame's classes: the workbench also says how its two columns share the width. */
const frameClass = (layout: Layout, side: SideWidth) =>
  layout === 'workbench' ? `${FRAME.workbench} ${COLUMNS[side]}` : FRAME[layout]

/** Closes the side of the workbench, or opens it again. It says which by its name and its pressed state. */
function SideToggle({ closed, onToggle }: { closed: boolean; onToggle: () => void }) {
  const { t } = useCopy()
  const Icon = closed ? PanelRightOpen : PanelRightClose
  const name = closed ? t.task.tabs.show : t.task.tabs.hide
  return (
    <button
      type="button"
      aria-label={name}
      title={name}
      aria-pressed={!closed}
      onClick={onToggle}
      className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
    >
      <Icon aria-hidden className="size-4" />
    </button>
  )
}

/** The column with the head, the actions and the conversation in each shape. */
const MAIN: Record<Layout, string> = {
  // Its blocks keep their height and the column scrolls when they do not fit, never cut (#1793).
  workbench: 'flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto',
  tabbed: `${WELL} shrink-0`,
  stack: `min-w-0 ${STACK}`,
}

/** The side with the task's tabs in each shape. */
const SIDE: Record<Layout, string> = {
  workbench: 'flex min-h-0 min-w-0 flex-1 flex-col gap-4',
  tabbed: `${WELL} min-h-0 flex-1`,
  stack: STACK,
}

/**
 * The shape of the task from where it is shown and what was picked, decided in one place so the view only
 * reads it: beside the conversation, one tab at a time, or everything stacked.
 */
function arrange(a: { workbench: boolean; wide: boolean; tabbed: boolean; picked?: TaskTab }) {
  const beside = a.workbench && a.wide && !a.tabbed
  /** Tabs take the place of the stack, beside the conversation or over it. */
  const split = beside || a.tabbed
  const tab: TaskTab = a.picked ?? (a.tabbed ? 'conversation' : 'timeline')
  const talking = a.tabbed && tab === 'conversation'
  const layout: Layout = beside ? 'workbench' : a.tabbed ? 'tabbed' : 'stack'
  return { layout, beside, split, tab, talking }
}

/** How the conversation's wrapper shows: gone under another tab, without a box of its own beside or under tabs. */
function threadClass(split: boolean, tabbed: boolean, talking: boolean) {
  return split ? (tabbed && !talking ? 'hidden' : 'contents') : undefined
}

/** The tabs of the task's side, and of the whole task when it shows one tab at a time. */
function TaskTabs({
  tabbed,
  tab,
  counts,
  onPick,
}: {
  tabbed: boolean
  tab: TaskTab
  counts: Record<TaskTab, number>
  onPick: (tab: TaskTab) => void
}) {
  const { t } = useCopy()
  return (
    <div
      role="tablist"
      aria-label={t.task.tabs.label}
      className={
        tabbed
          ? 'flex gap-1 overflow-x-auto overflow-y-hidden border-t border-border px-2'
          : 'flex gap-1 overflow-x-auto rounded-xl border border-border bg-card p-1'
      }
    >
      {(tabbed ? PANES : TASK_TABS).map((name) => (
        <button
          key={name}
          type="button"
          role="tab"
          aria-selected={tab === name}
          onClick={() => onPick(name)}
          className={
            tabbed
              ? `-mb-px flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 text-[13px] transition-colors ${
                  tab === name
                    ? 'border-primary font-medium text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`
              : `flex h-8 shrink-0 grow items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[13px] transition-colors ${
                  tab === name
                    ? 'bg-muted font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                }`
          }
        >
          {t.task.tabs[name]}
          {counts[name] > 0 ? (
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {counts[name]}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  )
}

/** Which task it is and where it is: said in both heads, so written once. */
function TaskPlace({ task }: { task: TaskDetail['task'] }) {
  return (
    <>
      <ItemId item={task} size="large" link />
      <span className="min-w-0 truncate font-mono text-xs">{task.repository}</span>
      <StageBadge
        stage={task.stage}
        integrated={task.integrated}
        waitingForChecks={task.waitingForChecks}
        resolved={task.resolved}
        retryable={task.retryable}
      />
    </>
  )
}

/** The facts line of a task: cost, attempts, commit and the links out. Both heads show the same one. */
function TaskFacts({
  task,
  traceSessionUrl,
}: {
  task: TaskDetail['task']
  traceSessionUrl?: string | null
}) {
  const { t } = useCopy()
  return (
    <>
      <span className="font-mono text-xs tabular-nums">{money(task.costUsd)}</span>
      {task.attempts > 0 ? <span>{t.task.attempts(task.attempts)}</span> : null}
      {task.headSha ? <code className="text-xs">{shortSha(task.headSha)}</code> : null}
      {task.preRelease ? (
        <a
          href={task.preRelease.url}
          className="text-foreground underline underline-offset-2"
          target="_blank"
          rel="noreferrer"
        >
          {t.task.preRelease(task.preRelease.tag)}
        </a>
      ) : null}
      {task.release ? (
        <a
          href={task.release.url}
          className="font-medium text-foreground underline underline-offset-2"
          target="_blank"
          rel="noreferrer"
        >
          {t.task.release(task.release.tag)}
        </a>
      ) : null}
      {task.pullRequestUrl ? (
        <a
          href={task.pullRequestUrl}
          className="text-foreground underline underline-offset-2"
          target="_blank"
          rel="noreferrer"
        >
          {t.task.pullRequest}
        </a>
      ) : null}
      {traceSessionUrl ? (
        <a
          href={traceSessionUrl}
          className="text-foreground underline underline-offset-2"
          target="_blank"
          rel="noreferrer"
        >
          {t.task.traceSession}
        </a>
      ) : null}
    </>
  )
}

/** The head of the task: one sheet with the tabs as its last line when tabbed, the page's heading otherwise. */
function TaskHead({
  task,
  traceSessionUrl,
  above,
  tabs,
}: {
  task: TaskDetail['task']
  traceSessionUrl?: string | null
  above?: ReactNode
  /** The tabs, given only when the head is the sheet that holds them. */
  tabs?: ReactNode
}) {
  if (tabs) {
    return (
      // One sheet for the whole head, as every block of the factory: a strip that says which task and
      // where it is, its name and facts, and the tabs as the sheet's last line.
      <header className="-mx-3 shrink-0 border-b border-border bg-card">
        <div className="flex items-center gap-3 border-b border-border bg-muted/40 px-4 py-2 text-sm text-muted-foreground">
          <TaskPlace task={task} />
          <span className="ml-auto flex shrink-0 items-center">{above}</span>
        </div>
        <div className="px-4 py-3">
          <h1 className="line-clamp-2 text-[15px] font-semibold leading-snug tracking-tight">
            {task.title}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
            <TaskFacts task={task} traceSessionUrl={traceSessionUrl} />
          </div>
        </div>
        {tabs}
      </header>
    )
  }
  return (
    <div>
      <PageHeader title={task.title} above={above} />
      <div className="-mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <TaskPlace task={task} />
        <TaskFacts task={task} traceSessionUrl={traceSessionUrl} />
      </div>
    </div>
  )
}

/**
 * The question a waiting task can be answered on from the panel: its latest, while unanswered (#1693). Nothing
 * when the task is not waiting.
 */
function openQuestion(detail: Pick<TaskDetail, 'task' | 'questions'>) {
  if (detail.task.stage !== 'waiting') return undefined
  const latest = detail.questions.at(-1)
  return latest && latest.answer === null ? latest : undefined
}

/** What the agent asked the owner, and what was answered. Nothing when it asked nothing. */
function Questions({ detail, onAnswered }: { detail: TaskDetail; onAnswered: () => void }) {
  const { t } = useCopy()
  const { questions } = detail
  if (questions.length === 0) return null
  const open = openQuestion(detail)
  return (
    <Surface title={t.task.questions} icon={CircleHelp} count={questions.length}>
      <Rows>
        {questions.map((q) => (
          <Row
            key={q.id}
            lead={<RowIcon icon={CircleHelp} tone={q.answer ? 'neutral' : 'warning'} />}
            below={
              q === open ? (
                <AnswerQuestion
                  key={q.id}
                  taskId={detail.task.id}
                  question={q}
                  onAnswered={onAnswered}
                />
              ) : undefined
            }
          >
            <span className={`block whitespace-pre-wrap text-sm ${READABLE}`}>{q.body}</span>
            <span className={`mt-1 block text-[13px] text-muted-foreground ${READABLE}`}>
              {q.answer ? t.task.answered(q.answeredBy ?? '', q.answer) : t.task.replyHint}
            </span>
            {q === open && detail.evidence.length === 0 ? (
              <span className={`mt-1 block text-[13px] text-muted-foreground ${READABLE}`}>
                {t.task.noChecksAsked}
              </span>
            ) : null}
          </Row>
        ))}
      </Rows>
    </Surface>
  )
}

/** The answer to the open question, typed on the task page and taken as an answer on the issue would be (#1693). */
function AnswerQuestion({
  taskId,
  question,
  onAnswered,
}: {
  taskId: number
  question: TaskDetail['questions'][number]
  onAnswered: () => void
}) {
  const { t } = useCopy()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  if (message === t.requests.answered) return <p role="status">{message}</p>
  return (
    <div className="ml-10 space-y-2 pb-2">
      <label className="block">
        <span className="text-xs text-foreground">{t.requests.answerLabel}</span>
        <Textarea
          aria-label={t.requests.answerLabel}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          maxLength={4000}
          className="mt-1 w-full"
        />
      </label>
      <Assist
        kind="answer"
        text={text}
        context={`the question: ${question.body}`}
        onUse={(p) => setText(p.text)}
      />
      <Button
        size="sm"
        disabled={busy || text.trim() === ''}
        onClick={() => {
          setBusy(true)
          post(`/api/requests/${taskId}/answer`, { questionId: question.id, text })
            .then(
              () => {
                setMessage(t.requests.answered)
                onAnswered()
              },
              (e: unknown) => setMessage(e instanceof Error ? e.message : String(e)),
            )
            .finally(() => setBusy(false))
        }}
      >
        {t.requests.send}
      </Button>
      {message ? <p role="alert">{message}</p> : null}
    </div>
  )
}

/** The stages where the owner has to act, and so where a failed check is said before any tab (#1593). */
const OWNER_STAGES = ['waiting', 'handoff', 'failed'] as const
type OwnerStage = (typeof OWNER_STAGES)[number]
const ownerStage = (stage: string): stage is OwnerStage =>
  (OWNER_STAGES as readonly string[]).includes(stage)

/**
 * The checks that failed in the latest verification, with what they printed and the next step, in the main
 * column: the owner sees what broke without opening the evidence tab. Nothing when no check failed, or when the
 * task is not waiting for a person.
 */
function FailedChecks({
  detail,
  onOpenEvidence,
}: {
  detail: TaskDetail
  /** Opens the evidence tab; given only when the task shows in tabs. */
  onOpenEvidence?: () => void
}) {
  const { t } = useCopy()
  const stage = detail.task.stage
  if (!ownerStage(stage)) return null
  const failed = failedChecksOf(detail.evidence)
  if (failed.length === 0) return null
  return (
    <Surface title={t.task.failedChecks} icon={CircleX} count={failed.length}>
      <Rows>
        {failed.map((e) => {
          const excerpt = failureExcerpt(e.output)
          return (
            <Row
              key={e.id}
              lead={<RowIcon icon={CircleX} tone="destructive" />}
              below={
                e.output ? (
                  <pre className="ml-10 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs text-foreground">
                    {e.output}
                  </pre>
                ) : undefined
              }
            >
              <code className="block break-words text-[13px]">{e.command}</code>
              <span className="block font-mono text-[11px] text-muted-foreground">
                <MetaLine
                  items={[
                    e.timedOut ? t.task.failedCheckTimedOut : t.task.failedCheckMeta(e.exitCode),
                    shortSha(e.sha),
                  ]}
                />
              </span>
              {excerpt ? (
                <code className="mt-1 block whitespace-pre-wrap break-words text-xs">
                  {excerpt}
                </code>
              ) : null}
            </Row>
          )
        })}
      </Rows>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[13px] text-muted-foreground">
        <span className={READABLE}>{t.task.failedCheckNext[stage]}</span>
        {onOpenEvidence ? (
          <button
            type="button"
            onClick={onOpenEvidence}
            className="text-foreground underline underline-offset-2"
          >
            {t.task.openEvidence}
          </button>
        ) : null}
      </div>
    </Surface>
  )
}

const CI_ICON = { running: Clock, passed: CircleCheck, failed: CircleX } as const

/** Each GitHub check of the pull request's head with its state and a link to its run. Nothing when none reported. */
function PullRequestChecks({ ci }: { ci: TaskDetail['task']['ci'] }) {
  const { t } = useCopy()
  if (!ci) return null
  return (
    <Surface title={t.task.ciChecks} icon={CircleCheck} count={ci.checks.length}>
      <Rows>
        {ci.checks.map((c) => (
          <Row
            key={c.name}
            href={c.url ?? undefined}
            lead={<RowIcon icon={CI_ICON[c.state]} tone={CI_TONE[c.state]} />}
            title={c.name}
            trail={t.task.ciState[c.state]}
          />
        ))}
      </Rows>
    </Surface>
  )
}

function ReleaseIssue({
  delivery,
  timeline,
}: {
  delivery: TaskDetail['deliveries'][number]
  timeline: TimelineEvent[]
}) {
  const { t } = useCopy()
  // A release can have several delivery rows. Show its evidence only under the first tag.
  // The earlier event waiting for the tag workflow has the same commit and tag.
  const outcome = timeline.find(
    ({ stage, detail }) =>
      stage === 'released' &&
      detail?.mergeSha === delivery.sha &&
      typeof detail.tag === 'string' &&
      detail.tag.split(', ')[0] === delivery.tag &&
      (detail.issueClosed === true ||
        typeof detail.issueComment === 'string' ||
        typeof detail.issueError === 'string'),
  )?.detail
  if (!outcome) return null
  return (
    <>
      {outcome.issueClosed === true && (
        <span className="mt-1 block text-sm">{t.task.issueClosedAtRelease}</span>
      )}
      {typeof outcome.issueError === 'string' && (
        <span className="mt-1 block break-words text-sm">
          {t.task.issueUpdateFailed} {outcome.issueError}
        </span>
      )}
      {typeof outcome.issueComment === 'string' && (
        <span className="mt-1 block text-sm">
          {t.task.issueCommentPosted}
          <span className="block whitespace-pre-wrap break-words text-muted-foreground">
            {outcome.issueComment}
          </span>
        </span>
      )}
    </>
  )
}

/** The pre-releases and releases the task went out in. Nothing before the first. */
export function Deliveries({
  deliveries,
  timeline = [],
}: {
  deliveries: TaskDetail['deliveries']
  timeline?: TimelineEvent[]
}) {
  const { t } = useCopy()
  if (deliveries.length === 0) return null
  return (
    <Surface title={t.task.deliveries} icon={PackageCheck} count={deliveries.length}>
      <Rows>
        {deliveries.map((d) => (
          <Row
            key={d.id}
            lead={<RowIcon icon={d.kind === 'release' ? Rocket : PackageCheck} tone="success" />}
          >
            <span className="block truncate text-sm">
              <span className="font-medium">
                {d.kind === 'release' ? t.task.deliveryRelease : t.task.deliveryPreRelease}
              </span>{' '}
              <a
                href={d.url}
                className="text-foreground underline underline-offset-2"
                target="_blank"
                rel="noreferrer"
              >
                {d.tag}
              </a>
            </span>{' '}
            <span className="block truncate font-mono text-[11px] text-muted-foreground">
              {t.task.deliveryMeta(shortSha(d.sha), d.actor, ago(d.at, Date.now(), t.time))}
            </span>
            {d.kind === 'release' && <ReleaseIssue delivery={d} timeline={timeline} />}
          </Row>
        ))}
      </Rows>
    </Surface>
  )
}

/** Every agent pass of the task as a table: who ran, with what, and what it cost. Nothing before the first. */
function Runs({ runs }: { runs: RunView[] }) {
  const { t } = useCopy()
  if (runs.length === 0) return null
  return (
    <Surface title={t.task.executions} icon={Bot} count={runs.length}>
      <div className="overflow-x-auto">
        <Table>
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{t.task.role}</Table.HeaderCell>
              <Table.HeaderCell>{t.task.agent}</Table.HeaderCell>
              <Table.HeaderCell>{t.task.model}</Table.HeaderCell>
              <Table.HeaderCell>{t.skills.title}</Table.HeaderCell>
              <Table.HeaderCell>{t.task.attempt}</Table.HeaderCell>
              <Table.HeaderCell>{t.task.tokens}</Table.HeaderCell>
              <Table.HeaderCell>{t.task.cost}</Table.HeaderCell>
              <Table.HeaderCell>{t.task.time}</Table.HeaderCell>
              <Table.HeaderCell>{t.task.result}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {runs.map((r) => (
              <Table.Row key={r.id}>
                <Table.Cell>{r.role}</Table.Cell>
                <Table.Cell>
                  <span className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
                    <AgentIcon agent={r.harness} size="sm" />
                    {r.harness}
                  </span>
                </Table.Cell>
                <Table.Cell className="whitespace-nowrap font-medium">
                  {modelOf(r, t.task)}
                </Table.Cell>
                <Table.Cell>
                  {r.skills == null
                    ? t.skills.legacy
                    : r.skills.length === 0
                      ? t.configuration.none
                      : r.skills.map((s) => (
                          <div key={s.source + '/' + s.name}>
                            <MetaLine
                              items={[
                                s.name,
                                s.source,
                                <code key="commit">{s.commit ?? t.skills.unknown}</code>,
                              ]}
                            />
                          </div>
                        ))}
                </Table.Cell>
                <Table.Cell numeric>{r.attempt}</Table.Cell>
                <Table.Cell numeric className="whitespace-nowrap">
                  {r.tokensIn === null && r.tokensOut === null ? (
                    <span className="font-sans text-muted-foreground">{t.task.notReported}</span>
                  ) : (
                    `${r.tokensIn ?? '?'} / ${r.tokensOut ?? '?'}`
                  )}
                </Table.Cell>
                <Table.Cell numeric>
                  {r.costUsd === null ? (
                    <span className="font-sans text-muted-foreground">{t.task.notReported}</span>
                  ) : (
                    money(r.costUsd)
                  )}
                </Table.Cell>
                <Table.Cell numeric className="whitespace-nowrap">
                  {t.task.seconds((r.durationMs / 1000).toFixed(1))}
                </Table.Cell>
                <Table.Cell className="whitespace-nowrap">
                  {r.quota ? t.task.outOfQuota : r.ok ? t.task.finished : t.task.failed}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>
    </Surface>
  )
}

/** The checks that ran on the task with what each kept, and the proofs of its tests. */
export function Evidence({
  evidence,
  testProofs = [],
  taskId,
  asked = false,
}: {
  evidence: TaskDetail['evidence']
  testProofs?: TaskDetail['testProofs']
  taskId: number
  /** The task waits on a question the agent asked before any check ran (#1693). */
  asked?: boolean
}) {
  const { t } = useCopy()
  return (
    <Surface title={t.task.evidence} icon={FlaskConical}>
      {evidence.length === 0 ? (
        <Quiet>{asked ? t.task.noChecksAsked : t.task.noChecks}</Quiet>
      ) : (
        <Rows>
          {evidence.map((e) => (
            <Row
              key={e.id}
              lead={<RowIcon icon={FlaskConical} tone={e.passed ? 'success' : 'destructive'} />}
              trail={<Pass ok={e.passed} />}
              below={
                e.artifacts.length > 0 || e.omitted.length > 0 || e.output ? (
                  <div className="pl-10 text-xs">
                    {e.artifacts.length > 0 || e.omitted.length > 0 ? (
                      <div>
                        <span className="text-muted-foreground">{t.task.artifacts}</span>
                        <ul>
                          {e.artifacts.map((a) => (
                            <li key={a.id}>
                              <a
                                href={`/api/panel/tasks/${taskId}/artifacts/${a.id}`}
                                download={a.path.split('/').pop()}
                                className="underline"
                              >
                                {a.path}
                              </a>{' '}
                              <span className="text-muted-foreground">
                                {t.task.artifactSize(Math.ceil(a.sizeBytes / 1024))}
                              </span>
                            </li>
                          ))}
                          {e.omitted.map((reason) => (
                            <li key={reason} className="text-muted-foreground">
                              {t.task.artifactOmitted(reason)}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {e.output ? (
                      <details className="mt-2">
                        <summary className="cursor-pointer text-muted-foreground">
                          {t.task.output}
                        </summary>
                        <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-muted p-2 text-foreground">
                          {e.output}
                        </pre>
                      </details>
                    ) : null}
                  </div>
                ) : undefined
              }
            >
              <code className="block break-words text-[13px]">{e.command}</code>{' '}
              <span className="block font-mono text-[11px] text-muted-foreground">
                {t.task.evidenceMeta(shortSha(e.sha), e.exitCode, (e.durationMs / 1000).toFixed(1))}
              </span>
            </Row>
          ))}
        </Rows>
      )}
      {testProofs.length > 0 ? (
        <Rows label={t.task.testProof}>
          {testProofs.map((p) => (
            <Row
              key={p.id}
              title={t.task.testProofOutcome[p.outcome]}
              meta={t.task.testProofMeta(shortSha(p.sha), p.files.length)}
              detail={p.detail ? <code className="text-xs">{p.detail}</code> : undefined}
            />
          ))}
        </Rows>
      ) : null}
    </Surface>
  )
}

/** What each round of review said of the work, with the model that said it. */
export function Reviews({
  reviews,
  runs,
  timeline,
}: Pick<TaskDetail, 'reviews' | 'runs' | 'timeline'>) {
  const { t } = useCopy()
  return (
    <Surface title={t.task.reviews} icon={Eye}>
      {reviews.length === 0 ? (
        <Quiet>{t.task.notReviewed}</Quiet>
      ) : (
        <Rows>
          {reviews.map((r) => (
            <Row
              key={r.id}
              lead={<AgentIcon agent={r.reviewer} />}
              title={t.task.reviewLine(r.round, r.verdict)}
              meta={
                <>
                  {t.task.reviewedOn(r.reviewer, shortSha(r.sha))}
                  {modelLine(runs, timeline, r, t.task)}
                </>
              }
              detail={<span className={`block ${READABLE}`}>{r.summary}</span>}
              below={r.findings.length > 0 ? <Findings findings={r.findings} /> : undefined}
            />
          ))}
        </Rows>
      )}
    </Surface>
  )
}

/** What each security review said of the work. */
function SecurityReviews({ reviews }: { reviews: TaskDetail['securityReviews'] }) {
  const { t } = useCopy()
  return (
    <Surface title={t.task.securityReviews} icon={ShieldCheck}>
      {reviews.length === 0 ? (
        <Quiet>{t.task.noSecurityReview}</Quiet>
      ) : (
        <Rows>
          {reviews.map((r) => (
            <Row
              key={r.id}
              lead={r.harness ? <AgentIcon agent={r.harness} /> : <RowIcon icon={ShieldCheck} />}
              title={t.task.securityLine(r.round, r.verdict, r.outcome)}
              meta={<MetaLine items={[r.harness, r.model, r.effort, shortSha(r.sha)]} />}
              detail={<span className={`block ${READABLE}`}>{r.summary}</span>}
              below={r.findings.length > 0 ? <Findings findings={r.findings} /> : undefined}
            />
          ))}
        </Rows>
      )}
    </Surface>
  )
}

/**
 * Everything about one task: where it is, what it cost, what it did, and what a person can do. It is
 * shown in the side panel of the board and as a page of its own, so it takes the heading above it
 * (the way back) from whoever shows it.
 */
/** Why a queued task does not start, when the supervisor found its run or its repository's queue stalled (#2026). */
export function QueueStall({ task }: { task: TaskCard }) {
  const { t } = useCopy()
  const stall = stallWords(task.queue, t.board)
  if (!stall) return null
  return (
    <p
      role="status"
      className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
    >
      {stall}
    </p>
  )
}

export function TaskDetailView({
  id,
  above,
  focusRun,
  workbench = false,
  tabbed = false,
}: {
  id: number
  /** On a page of its own and a wide screen: the conversation beside the rest, which is in tabs. */
  workbench?: boolean
  /** In a column that has a height of its own: one tab at a time, the conversation first, each filling it. */
  tabbed?: boolean
  above?: ReactNode
  /** The pass to open the conversation at. */
  focusRun?: number
}) {
  const { t } = useCopy()
  const resource = useResource<TaskDetail>(`/api/panel/tasks/${id}`, { only: id })
  const detail = resource.data
  const transcript = useTranscript(id)
  const wide = useWidth() === 'expanded'
  const [picked, setTab] = useState<TaskTab>()
  const [closed, setClosed] = useState(false)
  const { layout, beside, split, tab, talking } = arrange({ workbench, wide, tabbed, picked })

  // An old or mistyped link names a task that is not there: say so, with the way back (#1603).
  if (resource.status === 404)
    return (
      <div role="status" className="space-y-2 p-4">
        <p className="text-sm font-medium">{t.task.notFound.title(id)}</p>
        <p className="text-sm text-muted-foreground">{t.task.notFound.body}</p>
        <Link to="/inbox" className="text-sm underline underline-offset-2">
          {t.task.notFound.back}
        </Link>
      </div>
    )
  if (resource.error) return <p className="text-sm text-destructive">{resource.error}</p>
  if (!detail) return <p className="text-sm text-muted-foreground">{t.task.loading}</p>
  const { task } = detail

  const counts: Record<TaskTab, number> = {
    conversation: 0,
    timeline: detail.timeline.length,
    activity: detail.watches.length + detail.coordinatorActions.length + detail.deliveries.length,
    // What the pull request changes is read from GitHub only once the tab is opened, so it has no count.
    changes: 0,
    runs: detail.runs.length,
    evidence: detail.evidence.length,
    reviews: detail.reviews.length + detail.securityReviews.length,
  }

  const tabs = <TaskTabs tabbed={tabbed} tab={tab} counts={counts} onPick={setTab} />
  const side: SideWidth = closed ? 'closed' : tab === 'changes' ? 'wide' : 'narrow'

  return (
    <div
      data-layout={layout}
      data-side={beside ? side : undefined}
      className={frameClass(layout, side)}
    >
      <div className={talking ? `${WELL} min-h-0 flex-1 overflow-y-auto` : MAIN[layout]}>
        <div className="relative">
          <TaskHead
            task={task}
            traceSessionUrl={detail.traceSessionUrl}
            above={above}
            tabs={tabbed ? tabs : undefined}
          />
          {beside && closed ? (
            <div className="absolute right-0 top-0">
              <SideToggle closed onToggle={() => setClosed(false)} />
            </div>
          ) : null}
        </div>

        <TaskActions detail={detail} onDone={resource.reload} />
        <QueueStall task={task} />
        <FailedChecks
          detail={detail}
          onOpenEvidence={split ? () => setTab('evidence') : undefined}
        />
        <Questions detail={detail} onAnswered={resource.reload} />

        <div className={threadClass(split, tabbed, talking)}>
          <Conversation
            detail={detail}
            events={transcript.events}
            error={transcript.error}
            focusRun={focusRun}
            tall={split}
            untitled={split}
            onDone={resource.reload}
          />
        </div>
      </div>
      <aside
        aria-label={t.task.tabs.label}
        hidden={beside && closed}
        className={talking || (beside && closed) ? 'hidden' : SIDE[layout]}
      >
        {beside ? (
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">{tabs}</div>
            <SideToggle closed={false} onToggle={() => setClosed(true)} />
          </div>
        ) : null}
        <TaskPane id="timeline" active={tab} split={split}>
          <TaskTimeline events={detail.timeline} />
        </TaskPane>
        <TaskPane id="activity" active={tab} split={split}>
          <WatchPanel watches={detail.watches} onDone={resource.reload} />

          {detail.coordinatorActions.length > 0 ? (
            <Surface title={t.coordinator.sectionTitle} icon={Workflow}>
              <CoordinatorActions actions={detail.coordinatorActions} />
            </Surface>
          ) : null}

          <PullRequestChecks ci={detail.task.ci} />

          <Deliveries deliveries={detail.deliveries} timeline={detail.timeline} />
        </TaskPane>
        <TaskPane id="changes" active={tab} split={split}>
          <Changes
            task={task}
            active={split && tab === 'changes'}
            canSendBack={actionsOf(detail).canSendBack}
            onDone={resource.reload}
          />
        </TaskPane>
        <TaskPane id="runs" active={tab} split={split}>
          <Runs runs={detail.runs} />
        </TaskPane>
        <TaskPane id="evidence" active={tab} split={split}>
          <Evidence
            evidence={detail.evidence}
            testProofs={detail.testProofs}
            taskId={detail.task.id}
            asked={openQuestion(detail) !== undefined}
          />

          <PlanSection plans={detail.plans} />
        </TaskPane>
        <TaskPane id="reviews" active={tab} split={split}>
          <Reviews reviews={detail.reviews} runs={detail.runs} timeline={detail.timeline} />

          <SecurityReviews reviews={detail.securityReviews} />
        </TaskPane>
      </aside>
    </div>
  )
}

/** What a review found, one line each, under its row. */
function Findings({
  findings,
}: {
  findings: { severity: string; file?: string | null; issue: string }[]
}) {
  return (
    <ul className={`list-disc space-y-1 pl-14 text-sm text-foreground ${READABLE}`}>
      {findings.map((f, i) => (
        <li key={i}>
          <strong>{f.severity}</strong>
          {f.file ? <code> {f.file}</code> : null}: {f.issue}
        </li>
      ))}
    </ul>
  )
}

/**
 * The model and effort a pass ran with, said as one line. A model or effort that was not recorded is said
 * to be unknown, never claimed to be the default.
 */
function modelOf(run: RunView, words: { notRecorded: string }): string {
  if (run.model === null && run.effort === null) return words.notRecorded
  const model = run.model ?? words.notRecorded
  const effort = run.effort
  return effort ? `${model}, ${effort}` : model
}

/**
 * The agent pass that made a review: the latest pass of that reviewer, in that attempt, made in the same run
 * before the review was written. A run starts at an intake, and attempts restart at one in each, so a pass of
 * another run or attempt is never the review's: with no such pass the model is left unknown.
 */
function reviewRun(runs: RunView[], timeline: TimelineEvent[], r: ReviewView): RunView | undefined {
  const reviewedAt = Date.parse(r.at)
  const started = timeline
    .filter((e) => e.stage === 'intake' && Date.parse(e.at) <= reviewedAt)
    .map((e) => Date.parse(e.at))
    .sort((x, y) => y - x)[0]
  return runs
    .filter(
      (x) =>
        x.role === 'reviewer' &&
        x.harness === r.reviewer &&
        x.attempt === r.round &&
        Date.parse(x.at) <= reviewedAt &&
        (started === undefined || Date.parse(x.at) >= started),
    )
    .sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0]
}

function modelLine(
  runs: RunView[],
  timeline: TimelineEvent[],
  r: ReviewView,
  words: { notRecorded: string },
): string {
  const run = reviewRun(runs, timeline, r)
  return `, ${run ? modelOf(run, words) : words.notRecorded}`
}
