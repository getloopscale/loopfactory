import { Sheet } from '@getloopscale/ui'
import { ListOrdered, type LucideIcon, PackageCheck, Timer, Zap } from 'lucide-react'
import { useCallback, useMemo } from 'react'
import { Link, useSearchParams } from 'react-router'
import { MetaLine } from 'loopzero-ui/meta-line'

import type {
  CockpitTasks,
  CoordinatorActionView,
  InboxItem,
  PulseReport,
  TaskCard,
} from '../../shared/panel'
import { Crew } from '../components/cockpit/Crew'
import { waitLine } from '../components/cockpit/CockpitCard'
import { CockpitHeading } from '../components/cockpit/CockpitNav'
import { actionIcon } from '../components/cockpit/icons'
import { LINE_MIN_WIDTH, LineHeader, LineRow, LineSection } from '../components/cockpit/LineTable'
import { TaskDock } from '../components/TaskDock'
import { TaskDetailView } from '../components/TaskDetail'
import { useCopy } from '../lib/copy'
import { useWidth } from '../lib/media'
import {
  LANES,
  laneOf,
  shortRepository,
  splitInbox,
  stateOf,
  type CockpitState,
  type Lane,
} from '../lib/cockpit'
import { ItemId } from '../components/ui/ItemId'
import { ago, stepLine } from '../lib/format'
import { useResource } from '../lib/live'

/** The groups of the list, in the order the owner reads them: what needs them first, what is done last. */
const SECTIONS: CockpitState[] = ['owner', 'moving', 'factory', 'queued', 'delivered']
const DELIVERIES = 6
const DECISIONS = 7

function Figure({
  icon: Icon,
  label,
  value,
}: {
  icon: LucideIcon
  label: string
  value: number | string | undefined
}) {
  return (
    <div className="flex items-center gap-2.5 px-4 py-2">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="text-xs text-foreground/80">{label}</span>
      <span className="ml-auto font-mono text-sm font-semibold tabular-nums">{value ?? '…'}</span>
    </div>
  )
}

/**
 * The floor as one list: a task is a row, a station is a column, and the rows are grouped by who has to act
 * next. Beside it, the day's numbers, the tool behind each role and the coordinator's latest decisions.
 */
export default function FloorPage() {
  const { t } = useCopy()
  // Only what the line shows: every task still on it, the latest deliveries and their total (#1967).
  const tasks = useResource<CockpitTasks>(`/api/panel/tasks?delivered=${DELIVERIES}`)
  const inbox = useResource<{ items: InboxItem[] }>('/api/panel/inbox')
  const pulse = useResource<PulseReport>('/api/panel/pulse', { everyMs: 30_000 })
  const feed = useResource<{ actions: CoordinatorActionView[] }>('/api/panel/coordinator', {
    everyMs: 30_000,
  })
  const [params, setParams] = useSearchParams()
  const open = Number(params.get('task')) || undefined
  /** Changes one key of the address and keeps the others, so closing a task keeps the station filter. */
  const setParam = useCallback(
    (key: string, value: string | null) =>
      setParams(
        (current) => {
          const next = new URLSearchParams(current)
          if (value === null) next.delete(key)
          else next.set(key, value)
          return next
        },
        { replace: true },
      ),
    [setParams],
  )
  const close = useCallback(() => setParam('task', null), [setParam])
  // The station the line is filtered to, kept in the address where a reload or a shared link finds it.
  const lane = LANES.find((each) => each === params.get('station')) ?? null
  const setLane = useCallback((next: Lane | null) => setParam('station', next), [setParam])
  // The group the line is filtered to, by who acts next, kept in the address beside the station.
  const who = SECTIONS.find((each) => each === params.get('who')) ?? null
  const setWho = useCallback((next: CockpitState | null) => setParam('who', next), [setParam])
  // With room for both, the task is docked beside the line, in the place of the day's column.
  const docked = useWidth() === 'expanded' && open !== undefined

  const asked = useMemo(
    () => new Map(splitInbox(inbox.data?.items ?? []).decide.map((item) => [item.task.id, item])),
    [inbox.data],
  )
  const groups = useMemo(() => {
    const waits = new Set(asked.keys())
    const by: Record<CockpitState, TaskCard[]> = {
      owner: [],
      moving: [],
      factory: [],
      queued: [],
      delivered: [],
    }
    // The server leaves out the older deliveries; one the owner still has to decide on comes with its inbox item.
    const seen = new Map((tasks.data?.tasks ?? []).map((task) => [task.id, task]))
    for (const item of asked.values())
      if (!seen.has(item.task.id)) seen.set(item.task.id, item.task)
    for (const task of seen.values())
      if (lane === null || laneOf(task) === lane) by[stateOf(task, waits)].push(task)
    for (const state of SECTIONS) by[state].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return by
  }, [tasks.data, asked, lane])
  const decided = useMemo(() => {
    const latest = new Map<number, CoordinatorActionView>()
    for (const row of feed.data?.actions ?? [])
      if (!latest.has(row.taskId)) latest.set(row.taskId, row)
    return latest
  }, [feed.data])

  /** What happens to a task now, and a second line under it, by the group it is in. */
  function status(task: TaskCard, state: CockpitState): { now: string; detail?: string } {
    const step = task.working
    if (state === 'owner') {
      const item = asked.get(task.id)
      return item
        ? { now: t.inbox[item.kind], detail: item.summary }
        : { now: t.cockpit.states.owner }
    }
    if (step?.step === 'checks')
      return { now: t.board.steps.checks, detail: step.checks.join(', ') }
    if (step) return { now: stepLine(step, t.board) }
    if (state === 'delivered')
      return {
        now: task.release?.tag ?? task.preRelease?.tag ?? t.cockpit.delivered.integrated,
      }
    if (state === 'queued') return { now: waitLine(task, t) || t.cockpit.queuedNoPlace }
    const wait = waitLine(task, t)
    const reason = decided.get(task.id)?.reason
    if (state === 'factory')
      return { now: wait || t.cockpit.handledNoReason, detail: wait ? reason : undefined }
    return { now: wait || t.cockpit.waitsMerge }
  }

  // A failed read keeps the last list on screen: the note says it may be behind.
  const stale = tasks.data !== undefined && tasks.error !== undefined
  const error = stale ? inbox.error : (tasks.error ?? inbox.error)
  const lead = pulse.data
    ? pulse.data.leadTimeP50Minutes === null
      ? t.cockpit.pulse.noDelivery
      : `${Math.round(pulse.data.leadTimeP50Minutes)} min`
    : undefined

  return (
    // On a wide screen the page keeps the height of the window: the line and the column beside it scroll.
    <div className={docked ? 'flex h-[calc(100vh-8.75rem)] gap-4' : undefined}>
      <div
        className={
          docked
            ? 'flex min-h-0 min-w-0 flex-1 flex-col'
            : 'min-[1760px]:flex min-[1760px]:h-[calc(100vh-8.75rem)] min-[1760px]:flex-col'
        }
      >
        <CockpitHeading title={t.cockpit.heading} lede={t.cockpit.lede} waiting={asked.size} />
        {error ? <p className="mb-4 text-sm text-destructive">{error}</p> : null}
        {stale && tasks.error ? (
          <p role="status" className="mb-4 text-sm text-muted-foreground">
            {t.cockpit.stale(tasks.error)}
          </p>
        ) : null}

        <div
          className={
            docked
              ? 'flex min-h-0 flex-1 flex-col'
              : 'grid grid-cols-[minmax(0,1fr)] items-start gap-4 min-[1760px]:min-h-0 min-[1760px]:flex-1 min-[1760px]:grid-cols-[minmax(0,1fr)_21rem] min-[1760px]:grid-rows-[minmax(0,1fr)] min-[1760px]:items-stretch'
          }
        >
          <div
            className={`overflow-auto rounded-xl border border-border bg-card ${docked ? 'min-h-0 flex-1' : 'min-[1760px]:min-h-0'}`}
          >
            <div className={LINE_MIN_WIDTH}>
              <div className="sticky top-0 z-10 bg-card">
                <LineHeader
                  lane={lane}
                  onLane={setLane}
                  who={who}
                  onWho={setWho}
                  groups={SECTIONS}
                />
              </div>
              {tasks.data ? (
                SECTIONS.map((state) => {
                  const rows = groups[state]
                  // Filtered to one station, a group with nothing there is left out rather than shown empty.
                  if (who !== null && state !== who) return null
                  if ((lane !== null || who !== null) && rows.length === 0) return null
                  const shown = state === 'delivered' ? rows.slice(0, DELIVERIES) : rows
                  const count =
                    state === 'delivered' && lane === null
                      ? Math.max(tasks.data?.deliveredTotal ?? 0, rows.length)
                      : rows.length
                  return (
                    <LineSection
                      key={state}
                      state={state}
                      title={t.cockpit.sections[state].title}
                      lede={t.cockpit.sections[state].lede}
                      empty={t.cockpit.sections[state].empty}
                      count={count}
                      footer={
                        state === 'delivered' && count > shown.length ? (
                          <Link
                            to="/engineering"
                            className="text-muted-foreground underline underline-offset-2"
                          >
                            {t.cockpit.delivered.all(count)}
                          </Link>
                        ) : undefined
                      }
                    >
                      {shown.map((task) => (
                        <LineRow key={task.id} task={task} state={state} {...status(task, state)} />
                      ))}
                    </LineSection>
                  )
                })
              ) : (
                <p className="px-4 py-6 text-sm text-muted-foreground">{t.layout.loading}</p>
              )}
              {tasks.data &&
              (lane !== null || who !== null) &&
              SECTIONS.every(
                (state) => (who !== null && state !== who) || !groups[state].length,
              ) ? (
                <p className="px-4 py-6 text-sm text-muted-foreground">{t.cockpit.filteredEmpty}</p>
              ) : null}
            </div>
          </div>

          <aside
            className={
              docked
                ? 'hidden'
                : 'grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:grid-cols-3 min-[1760px]:block min-[1760px]:min-h-0 min-[1760px]:space-y-4 min-[1760px]:overflow-y-auto'
            }
          >
            <section className="rounded-xl border border-border bg-card">
              <h2 className="border-b border-border px-4 py-2.5 text-sm font-semibold">
                {t.cockpit.today}
              </h2>
              <div className="divide-y divide-border">
                <Figure
                  icon={ListOrdered}
                  label={t.cockpit.pulse.queued}
                  value={pulse.data?.queued}
                />
                <Figure
                  icon={Zap}
                  label={t.cockpit.pulse.lastHour}
                  value={pulse.data?.deliveredLastHour}
                />
                <Figure
                  icon={PackageCheck}
                  label={t.cockpit.pulse.last24Hours}
                  value={pulse.data?.deliveredLast24Hours}
                />
                <Figure icon={Timer} label={t.cockpit.pulse.leadTime} value={lead} />
              </div>
            </section>

            <Crew />

            <section className="rounded-xl border border-border bg-card">
              <h2 className="flex items-center border-b border-border px-4 py-2.5 text-sm font-semibold">
                {t.cockpit.recent.heading}
                <Link
                  to="/cockpit/decisions"
                  className="ml-auto text-xs font-normal text-muted-foreground underline underline-offset-2"
                >
                  {t.cockpit.recent.all}
                </Link>
              </h2>
              <ul className="divide-y divide-border">
                {(feed.data?.actions ?? []).slice(0, DECISIONS).map((row) => {
                  const Icon = actionIcon(row.action)
                  return (
                    <li key={row.id}>
                      <Link
                        to={{ search: `?task=${row.taskId}` }}
                        className="flex items-start gap-2.5 px-4 py-2 hover:bg-muted/40"
                      >
                        <Icon
                          aria-hidden
                          className={`mt-0.5 size-4 shrink-0 ${row.outcome === 'escalated' ? 'stroke-warning' : row.outcome === 'failed' ? 'stroke-destructive' : row.outcome === 'applied' ? 'stroke-success' : 'stroke-muted-foreground'}`}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline justify-between gap-2 font-mono text-[11px]">
                            <span>
                              <MetaLine items={[row.action, t.coordinator.outcomes[row.outcome]]} />
                            </span>
                            <span className="shrink-0 text-muted-foreground">
                              {ago(row.at, Date.now(), t.time)}
                            </span>
                          </span>
                          <span className="block truncate text-xs text-foreground/80">
                            <ItemId item={row} /> {shortRepository(row.repository)} {row.title}
                          </span>
                        </span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            </section>
          </aside>
        </div>
      </div>
      {docked && open ? <TaskDock id={open} full={`/tasks/${open}`} onClose={close} /> : null}
      <Sheet open={!docked && open !== undefined} onOpenChange={(next) => !next && close()}>
        <Sheet.Content side="right" className="w-full max-w-2xl overflow-y-auto">
          <Sheet.Header>
            <Sheet.Title className="sr-only">{t.work.sheetTitle}</Sheet.Title>
            <Sheet.Description className="sr-only">{t.work.sheetDescription}</Sheet.Description>
            {open ? (
              <Link
                to={`/tasks/${open}`}
                className="text-sm text-foreground underline underline-offset-2"
              >
                {t.work.openInFull}
              </Link>
            ) : null}
          </Sheet.Header>
          <Sheet.Body>{open && !docked ? <TaskDetailView id={open} /> : null}</Sheet.Body>
        </Sheet.Content>
      </Sheet>
    </div>
  )
}
